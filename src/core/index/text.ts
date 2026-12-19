// impl/00 §4 indexText, kept apart from tools/index.ts so the hook and run.mjs bundles do not load
// ctx_index's fetch path (node:http) or zod at startup (GS6 hook budget; DEVIATIONS D-M3-R-1).
import type { Chunk, DbHandle, ProjectContext, SourceKind } from "../contracts/types.ts";
import { deleteSource, ftsInsert, sourcesByIdentity, storedChunkTexts } from "../store/fts.ts";
import { chunkText } from "./chunk.ts";

export type ChunkKind = "md" | "html" | "text";

/**
 * Chunk `text` and store it as one source of `sourceKind`. `chunks`, when given, must be
 * chunkText(text, kind); the hook passes the chunks it already made so the text is chunked once
 * (DEVIATIONS D-M7-FT-2).
 */
export function storeText(db: DbHandle, project: ProjectContext, sessionId: string, sourceKind: SourceKind, label: string, text: string, kind: ChunkKind, chunks: Chunk[] = chunkText(text, kind)): { sourceId: number; chunks: number } {
  const sourceId = ftsInsert(db, {
    projectKey: project.projectKey,
    sessionId,
    worktree: project.worktree,
    agent: project.agent,
    kind: sourceKind,
    label,
    bytes: Buffer.byteLength(text, "utf8"),
    chunkCount: chunks.length,
    createdAt: Date.now(),
  }, chunks);
  return { sourceId, chunks: chunks.length };
}

/** impl/00 §4: chunk `text` and store it as one `content` source; the hook and tools-exec path. */
export function indexText(db: DbHandle, ctx: ProjectContext, sessionId: string, source: string, text: string, kind: ChunkKind, chunks?: Chunk[]): { sourceId: number; chunks: number } {
  return storeText(db, ctx, sessionId, "content", source, text, kind, chunks);
}

/**
 * D-REINDEX-SUPERSEDE-1 (E-3): storeText for a ctx_index RE-index whose label is the source's own
 * recorded path or URL (see sourcesByIdentity in store/fts.ts for the identity rule; the handler
 * in tools/index.ts decides which inputs qualify). The new version replaces every older source
 * with the same identity, so a label-filtered search returns the current version only and stale
 * text stops answering as current. A byte-identical re-index (same chunk list as the newest
 * stored version) writes nothing and returns the existing source, so refreshing an unchanged
 * file does not grow the store. The new source is inserted BEFORE the old ones are deleted, so
 * a failed insert leaves the previous version searchable. Only content rows are removed; the
 * journal row of each index call stays, as does every other identity. Inputs whose label is a
 * caller-chosen collection name (raw content, a path with an explicit `source`) and captures
 * that are not re-indexes (ctx_execute output, hook spool, doctor report) keep plain
 * storeText/indexText: those append, each one a new source under the label.
 */
export function storeTextSuperseding(db: DbHandle, project: ProjectContext, sessionId: string, sourceKind: SourceKind, label: string, text: string, kind: ChunkKind, chunks: Chunk[] = chunkText(text, kind)): { sourceId: number; chunks: number } {
  const prior = sourcesByIdentity(db, { worktree: project.worktree, kind: sourceKind, label });
  if (prior.length > 0) {
    const stored = storedChunkTexts(db, prior[0]);
    const identical = stored.length === chunks.length && stored.every((c, i) => c.body === chunks[i].text && c.title === (chunks[i].title ?? ""));
    if (identical) {
      // The current version already holds this exact text: drop only staler duplicates of the
      // identity (a pre-supersede store can hold several) and keep the existing source and handle.
      for (const id of prior.slice(1)) deleteSource(db, id);
      return { sourceId: prior[0], chunks: chunks.length };
    }
  }
  const stored = storeText(db, project, sessionId, sourceKind, label, text, kind, chunks);
  for (const id of prior) deleteSource(db, id);
  return stored;
}
