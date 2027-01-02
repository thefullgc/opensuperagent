import type { Db } from "../db.js";
import { row, rows } from "../db.js";
import type { MemoryEntry } from "../../types.js";
import { newId, nowIso } from "../../ids.js";

interface MemoryRow {
  id: string;
  namespace: string;
  path: string;
  version: number;
  content: string;
  updated_by: string | null;
  created_at: string;
}

function mapMemory(r: MemoryRow): MemoryEntry {
  return {
    id: r.id,
    namespace: r.namespace,
    path: r.path,
    version: r.version,
    content: r.content,
    updatedBy: r.updated_by,
    createdAt: r.created_at,
  };
}

/**
 * Versioned cross-session Memory Store (inspired by Qoder Memory Stores).
 * Every write creates an immutable version row so history and audits survive
 * across ephemeral sandbox lifecycles.
 */
export class MemoryRepo {
  constructor(private readonly db: Db) {}

  getLatest(namespace: string, path: string): MemoryEntry | null {
    const r = row<MemoryRow>(
      this.db
        .prepare(
          `SELECT * FROM memory_entries
           WHERE namespace = ? AND path = ?
           ORDER BY version DESC LIMIT 1`,
        )
        .get(namespace, path),
    );
    return r ? mapMemory(r) : null;
  }

  history(namespace: string, path: string, limit = 20): MemoryEntry[] {
    return rows<MemoryRow>(
      this.db
        .prepare(
          `SELECT * FROM memory_entries
           WHERE namespace = ? AND path = ?
           ORDER BY version DESC LIMIT ?`,
        )
        .all(namespace, path, limit),
    ).map(mapMemory);
  }

  listLatest(namespace?: string): MemoryEntry[] {
    if (namespace) {
      return rows<MemoryRow>(
        this.db
          .prepare(
            `SELECT m.* FROM memory_entries m
             JOIN (
               SELECT namespace, path, MAX(version) AS max_v
               FROM memory_entries
               WHERE namespace = ?
               GROUP BY namespace, path
             ) latest ON m.namespace = latest.namespace
               AND m.path = latest.path
               AND m.version = latest.max_v
             ORDER BY m.path ASC`,
          )
          .all(namespace),
      ).map(mapMemory);
    }
    return rows<MemoryRow>(
      this.db
        .prepare(
          `SELECT m.* FROM memory_entries m
           JOIN (
             SELECT namespace, path, MAX(version) AS max_v
             FROM memory_entries
             GROUP BY namespace, path
           ) latest ON m.namespace = latest.namespace
             AND m.path = latest.path
             AND m.version = latest.max_v
           ORDER BY m.namespace ASC, m.path ASC`,
        )
        .all(),
    ).map(mapMemory);
  }

  put(input: {
    namespace: string;
    path: string;
    content: string;
    updatedBy?: string | null;
  }): MemoryEntry {
    const id = newId("mem");
    const now = nowIso();
    // Atomic version increment avoids UNIQUE(namespace, path, version) races under concurrent writes.
    this.db
      .prepare(
        `INSERT INTO memory_entries
         (id, namespace, path, version, content, updated_by, created_at)
         VALUES (
           ?, ?, ?,
           COALESCE((SELECT MAX(version) FROM memory_entries WHERE namespace = ? AND path = ?), 0) + 1,
           ?, ?, ?
         )`,
      )
      .run(
        id,
        input.namespace,
        input.path,
        input.namespace,
        input.path,
        input.content,
        input.updatedBy ?? null,
        now,
      );
    const inserted = row<MemoryRow>(
      this.db.prepare("SELECT * FROM memory_entries WHERE id = ?").get(id),
    );
    if (!inserted) {
      throw new Error("Failed to read inserted memory entry");
    }
    return mapMemory(inserted);
  }

  deletePath(namespace: string, path: string): boolean {
    const res = this.db
      .prepare("DELETE FROM memory_entries WHERE namespace = ? AND path = ?")
      .run(namespace, path);
    return Number(res.changes) > 0;
  }
}
