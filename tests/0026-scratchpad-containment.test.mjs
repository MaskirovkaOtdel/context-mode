// C-06: scratchpadOf() in src/entries/server.ts rejected a session id containing "/" but not
// one containing "\\". On Windows "\\" is the separator, so a host-supplied id like
// "..\\..\\x" passed the check and was joined into the scratchpad path - the containment the
// check exists to enforce was bypassable on exactly the platform where the separator
// differs. The same function also called readdirSync(userDir) unguarded after
// ownDir(userDir) passed; a directory removed in between threw synchronously inside
// hostRootsOf() during dispatch instead of reading as "no scratchpad".
// Fix (D-C06-SCRATCHPAD-1): reject both separators (and a drive prefix on win32 - a UNC
// prefix already carries backslashes), and guard the scan like ownDir already does.
// On POSIX a backslash is an ordinary filename character, so these tests build folders
// whose names literally contain backslashes: on the base the lookup finds them (the id is
// treated as one path component only by POSIX, as several by Windows), after the fix the
// id is rejected outright on every platform.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scratchpadOf } from "../src/entries/server.ts";

const posixOnly = { skip: process.platform === "win32" ? "the scratchpad layout uses the POSIX uid" : false };

// Builds <tmp>/claude-<uid>/slug/<dirName>/scratchpad and returns the scratchpad path.
// dirName is used verbatim, so a name containing "\\" is one POSIX component.
function buildScratch(t, dirName) {
  const tmpRoot = mkdtempSync(join(tmpdir(), "cm-scratchpad-c06-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const sessionDir = join(tmpRoot, `claude-${process.getuid()}`, "slug", dirName);
  const dir = join(sessionDir, "scratchpad");
  mkdirSync(dir, { recursive: true });
  return { tmpRoot, dir };
}

const meta = (sid) => ({ "claudecode/sessionId": sid });

describe("C-06 scratchpad session id containment", () => {
  test("a session id with a Windows traversal is rejected, not joined", posixOnly, (t) => {
    const sid = "..\\..\\evil";
    const { tmpRoot, dir } = buildScratch(t, sid);
    assert.equal(scratchpadOf(meta(sid), { CLAUDE_CODE_TMPDIR: tmpRoot }), undefined, `must not resolve ${dir}`);
  });

  test("a session id with an embedded backslash is rejected", posixOnly, (t) => {
    const sid = "a\\b";
    const { tmpRoot, dir } = buildScratch(t, sid);
    assert.equal(scratchpadOf(meta(sid), { CLAUDE_CODE_TMPDIR: tmpRoot }), undefined, `must not resolve ${dir}`);
  });

  test("a session id carrying a drive prefix and backslashes is rejected", posixOnly, (t) => {
    const sid = "C:\\evil";
    const { tmpRoot, dir } = buildScratch(t, sid);
    assert.equal(scratchpadOf(meta(sid), { CLAUDE_CODE_TMPDIR: tmpRoot }), undefined, `must not resolve ${dir}`);
  });

  test("a plain session id still resolves its scratchpad", posixOnly, (t) => {
    const { tmpRoot, dir } = buildScratch(t, "sess-normal");
    assert.equal(scratchpadOf(meta("sess-normal"), { CLAUDE_CODE_TMPDIR: tmpRoot }), dir);
  });

  test(
    "an unreadable user dir reads as no scratchpad instead of throwing",
    { skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs a non-root POSIX user for chmod to bite" : false },
    (t) => {
      const { tmpRoot } = buildScratch(t, "sess-normal");
      const userDir = join(tmpRoot, `claude-${process.getuid()}`);
      chmodSync(userDir, 0o000);
      t.after(() => chmodSync(userDir, 0o700));
      assert.equal(scratchpadOf(meta("sess-normal"), { CLAUDE_CODE_TMPDIR: tmpRoot }), undefined);
    },
  );
});
