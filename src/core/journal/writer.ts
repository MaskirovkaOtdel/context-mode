// D-WIN-EXIT-2 (T-F5, the open item of D-WIN-EXIT-1): the MCP server writes its own-call journal row on one writer
// thread with its own connection. The COMMIT of that row is one WAL fsync (synchronous stays as it is), and a slow
// Windows disk held it 1.6-4.6 s. On the main thread that held stdin 'end' and the SIGTERM after it, past GP9 "exit < 2 s".
// Now the main thread waits on a message, so EOF runs at once and SIGTERM ends the process while the COMMIT runs:
// a row whose COMMIT ended is in the WAL and the next open replays it; a COMMIT that had not ended leaves no row
// (ADR-0002 transaction model, as D-1457-AFTER-REPLY-1 does for its build). The reply still waits for the row.
// The thread starts with the server, is unref'd, and sits idle between calls (no timer).
// Its source is an ES module data: URL: no separate file in the bundle, and Node runs the process's --import preloads
// in it as in a file worker.
import type { Worker as WorkerType } from "node:worker_threads";
import { DB_TIMEOUT_MS } from "../contracts/constants.ts";
import { CtxError } from "../contracts/errors.ts";
import type { NewJournalRow } from "../contracts/types.ts";
import { NOW_ARGS, eventInsert } from "./append.ts";

// One connection per store path. A store that is gone is never created here (ADR-0002 decision 3): the reply is DB_GONE.
// The statements and the transaction are appendEvent's (BEGIN IMMEDIATE, ROLLBACK on error); created_at is taken inside it.
// D-1516-WRITER-INODE-1 (LC-1): each cached connection keeps the inode it was opened against, re-stat'ed on
// every message - hookDb's #1516 guard, inlined because this source is a self-contained data: URL module that
// cannot import the shared inoOf (store/db.ts). A heal swap or a rename-aside replaces the file at the path;
// without the check every later append commits into the unlinked old inode, resolves with a valid seq, and is
// silently lost for the rest of the process lifetime.
const WRITER_SOURCE = `
import { parentPort, workerData as w } from "node:worker_threads";
import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const open = new Map();
function inoOf(path) { try { return statSync(path).ino; } catch { return -1; } }
function handle(path) {
  let kept = open.get(path);
  if (kept !== undefined) {
    if (kept.db.isOpen && kept.ino === inoOf(path)) return kept.db;
    open.delete(path);
    try { kept.db.close(); } catch {}
    kept = undefined;
  }
  if (!existsSync(path)) return undefined;
  const db = new DatabaseSync(path, { timeout: w.timeoutMs });
  open.set(path, { db, ino: inoOf(path) });
  return db;
}
parentPort.on("message", (m) => {
  try {
    const db = handle(m.path);
    if (m.ins === undefined) return;
    if (db === undefined) return parentPort.postMessage({ id: m.id, gone: true });
    db.exec("BEGIN IMMEDIATE");
    try {
      const now = Date.now();
      for (const i of w.nowArgs) m.ins.args[i] = now;
      const res = db.prepare(m.ins.sql).run(...m.ins.args);
      const seq = res.changes === 1 || m.ins.keptSql === undefined ? Number(res.lastInsertRowid) : db.prepare(m.ins.keptSql).get(...m.ins.keptArgs).seq;
      db.exec("COMMIT");
      parentPort.postMessage({ id: m.id, seq });
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw err;
    }
  } catch (err) {
    if (m.ins !== undefined) parentPort.postMessage({ id: m.id, error: err instanceof Error ? err.message : String(err) });
  }
});
`;
const WRITER_URL = "data:text/javascript," + encodeURIComponent(WRITER_SOURCE);

interface Waiter { resolve: (seq: number) => void; reject: (err: unknown) => void }
type Reply = { id: number; seq?: number; gone?: true; error?: string };

export interface JournalWriter {
  /** Start the thread, so the first row does not wait for it to boot. */
  start(): void;
  /** Open the thread's connection to `path`, so the first row does not wait for it. */
  open(path: string): void;
  /** Insert one events row on the writer thread; resolves with its seq once the COMMIT ended. */
  append(path: string, row: NewJournalRow): Promise<number>;
}

export function journalWriter(): JournalWriter {
  let worker: WorkerType | undefined;
  let next = 0;
  const waiting = new Map<number, Waiter>();

  function thread(): WorkerType {
    if (worker !== undefined) return worker;
    // D-CI-PERF-3: node:worker_threads loads only here, never in a hook or a CLI command.
    const { Worker } = process.getBuiltinModule("node:worker_threads") as typeof import("node:worker_threads");
    const w: WorkerType = new Worker(new URL(WRITER_URL), { workerData: { timeoutMs: DB_TIMEOUT_MS, nowArgs: NOW_ARGS } });
    w.unref(); // never keeps the process alive; SIGTERM ends it with the process
    w.on("message", (m: Reply) => {
      const p = waiting.get(m.id);
      if (p === undefined) return;
      waiting.delete(m.id);
      if (m.gone === true) p.reject(new CtxError("DB_GONE"));
      else if (m.error !== undefined) p.reject(new Error(m.error));
      else p.resolve(m.seq as number);
    });
    // A thread that ended fails the rows it held; the next row starts a new one.
    const ended = (err: unknown): void => {
      if (worker === w) worker = undefined;
      for (const p of waiting.values()) p.reject(err);
      waiting.clear();
    };
    w.once("error", ended);
    w.once("exit", (code) => ended(new Error("journal writer ended with exit code " + code)));
    worker = w;
    return w;
  }

  return {
    start() {
      thread();
    },
    open(path) {
      thread().postMessage({ path });
    },
    append(path, row) {
      return new Promise<number>((resolve, reject) => {
        const id = (next += 1);
        const w = thread();
        waiting.set(id, { resolve, reject });
        w.postMessage({ id, path, ins: eventInsert(row, 0) });
      });
    },
  };
}
