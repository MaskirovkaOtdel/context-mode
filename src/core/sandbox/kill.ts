// impl/03 §4, AS1, AS4, AS5, DECISIONS-r9 F6: POSIX process-group SIGTERM then SIGKILL after
// KILL_GRACE_MS; Windows mirrors that shape in two taskkill passes (D-C04-KILL-1 below), with no
// shell. Never a Job Object (needs a new ADR).
// D-1337-EXIT-SETTLE-1 (#1337): the Windows kill is an async spawn, so the host event loop never waits on taskkill.exe.
// D-C04-KILL-1 (C-04): Windows used to run a single `taskkill /F /T` - an immediate force kill, so
// the tree never got the graceful phase POSIX gets from SIGTERM (no chance to flush output, release
// locks or remove temp files). Now the first pass is `taskkill /T /PID` (no /F: ask the tree to
// terminate) and the /F pass follows after KILL_GRACE_MS, the SIGKILL analogue - or at once when
// the graceful pass reports the tree cannot close on its own (non-zero exit or spawn error). Both
// passes and the grace timer stay unref'd, exactly like the POSIX SIGKILL timer: killTree returns
// at once and a kill on an already-dead tree is a swallowed no-op.
import { spawn, type ChildProcess } from "node:child_process";
import { KILL_GRACE_MS } from "../contracts/constants.ts";

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    // Negative pid = every process in group `pid` (the child is spawned detached, so it leads its group).
    process.kill(-pid, signal);
  } catch {
    // ESRCH: the group is already gone. Any other kill error is also not the caller's concern (§4 Error cases).
  }
}

function taskkill(pid: number, force: boolean): ChildProcess | undefined {
  try {
    const t = spawn("taskkill", force ? ["/F", "/T", "/PID", String(pid)] : ["/T", "/PID", String(pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    // Non-zero exit or a missing taskkill: the process is already gone (§4 step 2b).
    t.on("error", () => {});
    return t;
  } catch {
    // spawn threw (bad argv): the caller still gets its result from the exit path.
    return undefined;
  }
}

/** Best-effort kill of the tree rooted at `pid`. Returns at once; never throws; never blocks the event loop. */
export function killTree(pid: number): void {
  if (process.platform !== "win32") {
    signalGroup(pid, "SIGTERM");
    // DEVIATIONS D-M2-T4-1: void signature gives the caller no handle, so the timer is unref'd and
    // a SIGKILL to a group that already exited is a swallowed ESRCH.
    setTimeout(() => signalGroup(pid, "SIGKILL"), KILL_GRACE_MS).unref();
    return;
  }
  let forced = false;
  const force = (): void => {
    if (forced) return;
    forced = true;
    taskkill(pid, true)?.unref();
  };
  const graceful = taskkill(pid, false);
  if (graceful === undefined) {
    // The graceful pass could not even start: fall back to the pre-C-04 behaviour at once.
    force();
    return;
  }
  setTimeout(force, KILL_GRACE_MS).unref();
  // A tree that can only be terminated forcefully says so with a non-zero exit: do not make it
  // wait out the grace. An exit of 0 only means the request was delivered, so the /F pass still
  // follows on the timer for a tree that ignores the request (the SIGKILL analogue).
  graceful.on("error", force);
  graceful.on("close", (code) => {
    if (code !== 0) force();
  });
  graceful.unref();
}
