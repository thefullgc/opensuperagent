import type { Db } from "../db.js";
import { row, rows } from "../db.js";
import type { RepoAuthMode, RepositoryRecord } from "../../types.js";
import { nowIso } from "../../ids.js";

interface RepoDbRow {
  id: string;
  name: string;
  url: string;
  default_branch: string;
  auth_mode: string;
  secret_ref: string | null;
  cache_path: string;
  created_at: string;
  updated_at: string;
}

function mapRepo(r: RepoDbRow): RepositoryRecord {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    defaultBranch: r.default_branch,
    authMode: r.auth_mode as RepoAuthMode,
    secretRef: r.secret_ref,
    cachePath: r.cache_path,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class RepositoryRepo {
  constructor(private readonly db: Db) {}

  get(id: string): RepositoryRecord | null {
    const r = row<RepoDbRow>(
      this.db.prepare("SELECT * FROM repositories WHERE id = ?").get(id),
    );
    return r ? mapRepo(r) : null;
  }

  list(): RepositoryRecord[] {
    return rows<RepoDbRow>(
      this.db.prepare("SELECT * FROM repositories ORDER BY id").all(),
    ).map(mapRepo);
  }

  upsert(input: {
    id: string;
    name: string;
    url: string;
    defaultBranch?: string;
    authMode?: RepoAuthMode;
    secretRef?: string | null;
    cachePath: string;
  }): RepositoryRecord {
    const now = nowIso();
    const existing = this.get(input.id);
    this.db
      .prepare(
        `INSERT INTO repositories
         (id, name, url, default_branch, auth_mode, secret_ref, cache_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           url = excluded.url,
           default_branch = excluded.default_branch,
           auth_mode = excluded.auth_mode,
           secret_ref = excluded.secret_ref,
           cache_path = excluded.cache_path,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.name,
        input.url,
        input.defaultBranch ?? "main",
        input.authMode ?? "none",
        input.secretRef ?? null,
        input.cachePath,
        existing?.createdAt ?? now,
        now,
      );
    return this.get(input.id)!;
  }

  delete(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM repositories WHERE id = ?")
      .run(id);
    return Number(res.changes) > 0;
  }
}
