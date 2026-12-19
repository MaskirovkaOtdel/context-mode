// DEVIATIONS D-WIN-ATOMIC-1. The one place that replaces a file by rename. On Windows a rename over a file that
// another process holds open (the host watching settings.json, antivirus, an indexer) fails with EPERM/EBUSY/EACCES;
// the hold is short, so retry a few times, then fail with the file name and what to close.
import { chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { ATOMIC_RENAME_BUSY_CODES, ATOMIC_RENAME_DELAY_MS, ATOMIC_RENAME_RETRIES, ATOMIC_TMP_MARK, ATOMIC_TMP_PREFIX } from "../contracts/constants.ts";

export interface AtomicOptions {
  platform?: NodeJS.Platform;
  rename?: (from: string, to: string) => void;
  unlink?: (file: string) => void;
  sleep?: (ms: number) => void;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function errCode(e: unknown): string | undefined { return (e as NodeJS.ErrnoException).code; }

/** renameSync that retries "file in use" codes on win32 only; any other code or platform throws at once. */
export function renameWithRetry(from: string, to: string, opts: AtomicOptions = {}): void {
  const rename = opts.rename ?? renameSync;
  const sleep = opts.sleep ?? sleepSync;
  const win = (opts.platform ?? process.platform) === "win32";
  for (let attempt = 0; ; attempt += 1) {
    try { rename(from, to); return; } catch (e) {
      const busy = win && ATOMIC_RENAME_BUSY_CODES.includes(errCode(e) ?? "");
      if (!busy || attempt >= ATOMIC_RENAME_RETRIES) throw e;
      sleep(ATOMIC_RENAME_DELAY_MS);
    }
  }
}

/** unlinkSync that retries "file in use" codes on win32 only (rollback removes a file the host may hold open).
 *  A missing file is done. On the last failure the error names the file and what to close. */
export function unlinkWithRetry(file: string, opts: AtomicOptions = {}): void {
  const unlink = opts.unlink ?? unlinkSync;
  const sleep = opts.sleep ?? sleepSync;
  const win = (opts.platform ?? process.platform) === "win32";
  for (let attempt = 0; ; attempt += 1) {
    try { unlink(file); return; } catch (e) {
      if (errCode(e) === "ENOENT") return;
      const busy = win && ATOMIC_RENAME_BUSY_CODES.includes(errCode(e) ?? "");
      if (!busy || attempt >= ATOMIC_RENAME_RETRIES) throw replaceFailure(file, e);
      sleep(ATOMIC_RENAME_DELAY_MS);
    }
  }
}

/** The error for a failed replace of `file`: names the file and, for a "file in use" code, what to close. */
export function replaceFailure(file: string, e: unknown): Error {
  const busy = ATOMIC_RENAME_BUSY_CODES.includes(errCode(e) ?? "");
  const cause = (e as Error).message;
  return new Error(busy
    ? `Could not replace ${file}: ${cause}. Fix: close the program using ${file}, then re-run`
    : `Could not write ${file}: ${cause}. Fix: check the path and its permissions, then re-run`, { cause: e });
}

/** Remove a leftover file (the tmp file, or a file a failed first write created) after a failed write. A tmp file the host or a scanner still holds must not hide the
 *  real error, so a failure here is dropped: the next run writes its own pid-named tmp file. DEVIATIONS D-WIN-ATOMIC-6. */
export function removeTmpFile(tmp: string, opts: AtomicOptions = {}): void {
  try { unlinkWithRetry(tmp, opts); } catch { /* leftover tmp file; the caller reports the write error */ }
}

/** D-ATOMIC-LINK-1 (LB-2): the file a write to `file` must actually replace, and the mode the replacement
 *  must carry. A symlinked target (the dotfiles-manager layout: stow, chezmoi, yadm) resolves to its real
 *  file, so the rename lands there and the link survives; a plain path resolves to itself. The mode comes
 *  from the resolved file when it exists, so a private config does not come back with the fresh tmp file's
 *  umask mode. A dangling link's realpath throws on purpose: the write fails naming `file` instead of
 *  silently severing the link. On Windows lstat/realpath follow the same contract for the links Node can
 *  create and a rename over the resolved path is the ordinary replace, so this stays safe there. */
function writeTarget(file: string): { target: string; mode?: number } {
  let link = false;
  try { link = lstatSync(file).isSymbolicLink(); } catch { return { target: file }; } // no file yet: plain write
  if (!link) {
    try { return { target: file, mode: statSync(file).mode & 0o777 }; } catch { return { target: file }; }
  }
  const target = realpathSync(file);
  try { return { target, mode: statSync(target).mode & 0o777 }; } catch { return { target }; }
}

/** Write `text` to a tmp file next to the resolved target of `file`, then rename it over that target
 *  (D-ATOMIC-LINK-1: through a symlink, with the existing file's mode carried onto the tmp file first).
 *  On failure the tmp file is removed, the old file is untouched, and the error names `file`. */
export function atomicWriteFile(file: string, text: string, opts: AtomicOptions = {}): void {
  let resolved: { target: string; mode?: number };
  try { resolved = writeTarget(file); } catch (e) { throw replaceFailure(file, e); }
  const { target, mode } = resolved;
  mkdirSync(path.dirname(target), { recursive: true });
  const tmp = path.join(path.dirname(target), `${ATOMIC_TMP_PREFIX}${path.basename(target)}${ATOMIC_TMP_MARK}${process.pid}`);
  try {
    writeFileSync(tmp, text);
    // Mode bits are POSIX: on Windows chmodSync only toggles the read-only flag, which would fight the rename.
    if (mode !== undefined && process.platform !== "win32") chmodSync(tmp, mode);
    renameWithRetry(tmp, target, opts);
  } catch (e) {
    removeTmpFile(tmp, opts);
    throw replaceFailure(file, e);
  }
}
