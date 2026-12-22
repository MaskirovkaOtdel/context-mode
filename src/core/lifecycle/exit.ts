// impl/11 §4. Exit on stdin EOF only; no timer, probe or `ps` call while idle (PRD P5, GP9).
// Parent death closes the stdin pipe on every OS, so it reaches this same `end` path
// (Assumptions A1, A2; DECISIONS-r9 F6: no Job Object, no ppid polling).
import { EXIT_DRAIN_MS, EXIT_SIGKILL_MS, EXIT_SIGTERM_MS } from "../contracts/constants.ts";

const CANCELLED = "notifications/cancelled"; // MCP: the server sends no reply to a cancelled request

/** D-1561-EXIT-DRAIN-1 (#1561): the requests read from stdin that have no reply on stdout yet. A batch client writes its
 *  requests and closes stdin at once; each of them is answered before the exit. */
export interface RequestDrain {
  /** A message read from stdin. */
  read(message: unknown): void;
  /** A message the server wrote to stdout. */
  sent(message: unknown): void;
  /** Calls `done` once no read request waits for its reply, or after EXIT_DRAIN_MS. */
  whenIdle(done: () => void): void;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export function requestDrain(): RequestDrain {
  // Counts, not a set: two in-flight requests may share one id (LH-3) and each is owed its own reply.
  const open = new Map<unknown, number>();
  let waiting: (() => void) | undefined;
  const bump = (id: unknown, by: number): void => {
    const n = (open.get(id) ?? 0) + by;
    if (n <= 0) open.delete(id);
    else open.set(id, n);
    if (waiting !== undefined && open.size === 0) waiting();
  };
  const readOne = (m: unknown): void => {
    if (Array.isArray(m)) {
      for (const el of m) readOne(el); // a batch frame is its elements (LH-3)
      return;
    }
    if (!isObj(m) || typeof m.method !== "string") return;
    if (m.method.startsWith("notifications/")) {
      // A notification is never answered, even when the frame carries an id (LH-4).
      if (m.method === CANCELLED && isObj(m.params)) bump(m.params.requestId, -1);
      return;
    }
    if ("id" in m) bump(m.id, 1);
  };
  const sentOne = (m: unknown): void => {
    if (Array.isArray(m)) {
      for (const el of m) sentOne(el);
      return;
    }
    if (isObj(m) && !("method" in m) && "id" in m) bump(m.id, -1);
  };
  return {
    read: readOne,
    sent: sentOne,
    whenIdle(done) {
      if (open.size === 0) return done();
      let fired = false;
      const once = (): void => {
        if (fired) return;
        fired = true;
        waiting = undefined;
        clearTimeout(timer);
        done();
      };
      waiting = once;
      const timer = setTimeout(once, EXIT_DRAIN_MS); // only after stdin EOF, never while idle
    },
  };
}

export function installExitGuard(opts: { onShutdown: () => void; isTTY: boolean; drain?: RequestDrain }): void {
  // §4 step 1: TTY gate (#534, #236). A terminal run never exits on idle.
  if (opts.isTTY) return;

  // §4 steps 2-5: one `end` listener; timers start only after EOF and never hold the loop.
  process.stdin.once("end", () => {
    const sigkillTimer = setTimeout(() => {
      process.kill(process.pid, "SIGKILL");
    }, EXIT_SIGKILL_MS);
    sigkillTimer.unref();
    const stop = (): void => {
      opts.onShutdown();
      const sigtermTimer = setTimeout(() => {
        // §4 step 4: the default SIGTERM handler should have exited by now; this module does not re-send it.
        console.error("context-mode: still running " + EXIT_SIGTERM_MS + " ms after SIGTERM");
      }, EXIT_SIGTERM_MS);
      sigtermTimer.unref();
      process.once("exit", () => {
        clearTimeout(sigtermTimer);
        clearTimeout(sigkillTimer);
      });
      process.kill(process.pid, "SIGTERM");
    };
    if (opts.drain === undefined) return stop();
    // D-1561-EXIT-DRAIN-1: the replies first; an empty write calls back once the writes before it left the process
    // (a pipe is async on Windows and macOS), so SIGTERM never cuts a reply.
    opts.drain.whenIdle(() => {
      if (process.stdout.writable) process.stdout.write("", () => stop());
      else stop();
    });
  });
}
