// LB-2: every setup write and restore goes through atomicWriteFile (tmp file + rename over the target).
// On base that (a) replaces a SYMLINKED host config with a regular file - silently severing the
// dotfiles-manager layout (stow/chezmoi/yadm) while the real target keeps the old content - and
// (b) drops the original file mode (a 0600 config comes back with the fresh tmp file's umask mode).
// The fix lives in the primitive, so Run.write, the key editor, rollback/remove restore and
// v1-remove all inherit it: a symlinked target is resolved and the real file is written instead,
// and the existing file's mode is carried onto the tmp file before the rename.
// Symlink cases are POSIX-only (Windows symlink creation needs privilege and rename-over-link
// semantics differ); the mode cases run everywhere mode bits are honoured.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { atomicWriteFile } from "../src/core/ops/atomic-file.ts";
import { readHostConfig, writeHostConfigEdit } from "../src/core/ops/host-config.ts";

const POSIX = process.platform !== "win32";
const modeOf = (p) => statSync(p).mode & 0o777;

function tmp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "cm-atomic-l2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("LB-2: atomicWriteFile follows symlinks and preserves the file mode", () => {
  test("symlink: the write lands on the real target and the link survives", { skip: !POSIX }, (t) => {
    const dir = tmp(t);
    const real = path.join(dir, "dotfiles", "settings.json");
    const linkDir = path.join(dir, "host");
    const link = path.join(linkDir, "settings.json");
    atomicWriteFile(real, '{"v":1}\n'); // creates the dotfiles-repo file (and its dir)
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(real, link, "file");
    atomicWriteFile(link, '{"v":2}\n');
    assert.equal(lstatSync(link).isSymbolicLink(), true, "the config path is still a symlink after the write");
    assert.equal(readFileSync(real, "utf8"), '{"v":2}\n', "the real target holds the new content");
    assert.equal(readFileSync(link, "utf8"), '{"v":2}\n', "reading through the link sees the new content");
  });

  test("symlink: a rollback-style restore (second write of the backup bytes) also lands on the target", { skip: !POSIX }, (t) => {
    const dir = tmp(t);
    const real = path.join(dir, "real.json");
    const link = path.join(dir, "link.json");
    writeFileSync(real, "original\n");
    symlinkSync(real, link, "file");
    atomicWriteFile(link, "setup-was-here\n"); // Run.write
    atomicWriteFile(link, "original\n"); // undo(): atomicWrite(e.file, base)
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(real, "utf8"), "original\n");
  });

  test("symlink: the key-editor path (writeHostConfigEdit) writes through the link", { skip: !POSIX }, (t) => {
    const dir = tmp(t);
    const real = path.join(dir, "dotfiles-settings.json");
    const link = path.join(dir, "settings.json");
    writeFileSync(real, '{\n  "model": "x"\n}\n');
    symlinkSync(real, link, "file");
    const cur = readHostConfig("kiro", link);
    writeHostConfigEdit(link, cur, { extra: 1 });
    assert.equal(lstatSync(link).isSymbolicLink(), true, "the key edit did not sever the link");
    assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { model: "x", extra: 1 });
  });

  test("mode: an existing 0600 file keeps 0600 after the write", { skip: !POSIX }, (t) => {
    const dir = tmp(t);
    const file = path.join(dir, "settings.json");
    writeFileSync(file, "secret\n");
    chmodSync(file, 0o600);
    atomicWriteFile(file, "secret-updated\n");
    assert.equal(readFileSync(file, "utf8"), "secret-updated\n");
    assert.equal(modeOf(file), 0o600, "a private config must not come back group-readable");
  });

  test("mode: an existing 0644 file keeps 0644 after the write", { skip: !POSIX }, (t) => {
    const dir = tmp(t);
    const file = path.join(dir, "settings.json");
    writeFileSync(file, "plain\n");
    chmodSync(file, 0o644);
    atomicWriteFile(file, "plain-updated\n");
    assert.equal(modeOf(file), 0o644);
  });

  test("mode: the mode is the target's, carried through a symlink", { skip: !POSIX }, (t) => {
    const dir = tmp(t);
    const real = path.join(dir, "real.json");
    const link = path.join(dir, "link.json");
    writeFileSync(real, "x\n");
    chmodSync(real, 0o600);
    symlinkSync(real, link, "file");
    atomicWriteFile(link, "y\n");
    assert.equal(readFileSync(real, "utf8"), "y\n", "the write landed on the target, not on a severed link path");
    assert.equal(modeOf(real), 0o600, "the resolved target keeps its mode");
  });

  test("new file: a write to a path that does not exist still works", (t) => {
    const dir = tmp(t);
    const file = path.join(dir, "sub", "fresh.json");
    atomicWriteFile(file, "fresh\n");
    assert.equal(readFileSync(file, "utf8"), "fresh\n");
  });

  test("dangling symlink: the write fails and the link is left in place", { skip: !POSIX }, (t) => {
    const dir = tmp(t);
    const link = path.join(dir, "link.json");
    symlinkSync(path.join(dir, "gone.json"), link, "file");
    assert.throws(() => atomicWriteFile(link, "x\n"), /Could not write/);
    assert.equal(lstatSync(link).isSymbolicLink(), true, "a failed write must not sever the link either");
  });
});
