import type { Db } from "../db.js";
import { row, rows } from "../db.js";
import type {
  EnvironmentBuildStatus,
  EnvironmentRecord,
  EnvironmentSpec,
} from "../../types.js";
import { nowIso } from "../../ids.js";

interface EnvironmentRow {
  id: string;
  name: string;
  description: string;
  spec: string;
  built_image: string | null;
  spec_hash: string | null;
  build_status: string;
  build_log: string | null;
  last_built_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapEnvironment(r: EnvironmentRow): EnvironmentRecord {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    spec: JSON.parse(r.spec) as EnvironmentSpec,
    builtImage: r.built_image,
    specHash: r.spec_hash,
    buildStatus: r.build_status as EnvironmentBuildStatus,
    buildLog: r.build_log,
    lastBuiltAt: r.last_built_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class EnvironmentRepo {
  constructor(private readonly db: Db) {}

  get(id: string): EnvironmentRecord | null {
    const r = row<EnvironmentRow>(
      this.db.prepare("SELECT * FROM environments WHERE id = ?").get(id),
    );
    return r ? mapEnvironment(r) : null;
  }

  list(): EnvironmentRecord[] {
    return rows<EnvironmentRow>(
      this.db.prepare("SELECT * FROM environments ORDER BY id").all(),
    ).map(mapEnvironment);
  }

  upsert(input: {
    id: string;
    name: string;
    description: string;
    spec: EnvironmentSpec;
    specHash: string;
  }): EnvironmentRecord {
    const now = nowIso();
    const existing = this.get(input.id);
    const specChanged = existing && existing.specHash !== input.specHash;
    this.db
      .prepare(
        `INSERT INTO environments
         (id, name, description, spec, built_image, spec_hash, build_status, build_log, last_built_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, 'idle', NULL, NULL, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           spec = excluded.spec,
           spec_hash = excluded.spec_hash,
           build_status = CASE WHEN environments.spec_hash != excluded.spec_hash THEN 'idle' ELSE environments.build_status END,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.name,
        input.description,
        JSON.stringify(input.spec),
        input.specHash,
        now,
        now,
      );
    if (specChanged) {
      // Keep previous built_image visible until the new build succeeds, but status is idle.
    }
    return this.get(input.id)!;
  }

  updateBuildState(
    id: string,
    update: {
      buildStatus: EnvironmentBuildStatus;
      builtImage?: string | null;
      specHash?: string | null;
      buildLog?: string | null;
      lastBuiltAt?: string | null;
    },
  ): void {
    const existing = this.get(id);
    if (!existing) return;
    this.db
      .prepare(
        `UPDATE environments
         SET build_status = ?,
             built_image = ?,
             spec_hash = ?,
             build_log = ?,
             last_built_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        update.buildStatus,
        update.builtImage !== undefined ? update.builtImage : existing.builtImage,
        update.specHash !== undefined ? update.specHash : existing.specHash,
        update.buildLog !== undefined ? update.buildLog : existing.buildLog,
        update.lastBuiltAt !== undefined ? update.lastBuiltAt : existing.lastBuiltAt,
        nowIso(),
        id,
      );
  }

  delete(id: string): boolean {
    const res = this.db.prepare("DELETE FROM environments WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }
}
