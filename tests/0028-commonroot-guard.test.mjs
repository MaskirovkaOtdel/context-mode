// Security family (commonRoot collapse): a worktree registered in a disjoint tree on the same
// volume collapsed the containment root to the volume root itself. The root now falls back to
// the session's own dir in that case. Run: node --test tests/0028-commonroot-guard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containmentRootOf } from "../src/core/project/resolve.ts";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });

function repo(base) {
  git(base, "init", "-q", ".");
  git(base, "config", "user.email", "t@t.t");
  git(base, "config", "user.name", "t");
  git(base, "commit", "-q", "--allow-empty", "-m", "x");
  return join(base, ".git");
}

test("a disjoint same-volume worktree no longer widens containment to the volume root", () => {
  // Two trees sharing only "/" (a repo under the home dir, a worktree under /tmp): before the
  // guard their common root was "/" itself, so the whole volume counted as inside the project.
  const home = mkdtempSync(join(process.env.HOME, "cm-root-home-"));
  const away = mkdtempSync(join(tmpdir(), "cm-root-away-"));
  const commonDir = repo(home);
  git(home, "worktree", "add", "-q", join(away, "wt"));
  const root = containmentRootOf(home, commonDir);
  assert.notEqual(root, "/");
  assert.equal(root, home); // the fallback: this session's own dir
});

test("a worktree inside the repo's parent keeps the shared root", () => {
  const home = mkdtempSync(join(tmpdir(), "cm-root-near-"));
  const commonDir = repo(home);
  git(home, "worktree", "add", "-q", join(home, "wt2"));
  const root = containmentRootOf(home, commonDir);
  assert.equal(root, join(home, "..")); // parent of the repo dir, as before (tmpdir itself)
});
