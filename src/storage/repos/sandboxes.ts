import type { Db } from "../db.js";
import { row, rows } from "../db.js";
import type {
  CliProbeResult,
  SandboxRecord,
  SandboxStatus,
} from "../../types.js";
import { newId, nowIso } from "../../ids.js";

interface SandboxRow {
  id: string;
  task_id: string;
  environment_id: string;
  provider: string;
  worker_id: string | null;
  instance_ref: string | null;
  status: string;
  image: string | null;
  workspace_path: string;
  vault_ids: string;
  capabilities: string;
  lease_expires_at: string | null;
  last_active_at: string;
  restart_count: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function mapSandbox(r: SandboxRow): SandboxRecord {
  return {
    id: r.id,
    taskId: r.task_id,
    environmentId: r.environment_id,
    provider: r.provider as SandboxRecord["provider"],
    workerId: r.worker_id,
    instanceRef: r.instance_ref,
    status: r.status as SandboxStatus,
    image: r.image,
    workspacePath: r.workspace_path,
    vaultIds: JSON.parse(r.vault_ids) as string[],
    capabilities: JSON.parse(r.capabilities) as CliProbeResult[],
    leaseExpiresAt: r.lease_expires_at,
    lastActiveAt: r.last_active_at,
    restartCount: r.restart_count,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class SandboxRepo {
  constructor(private readonly db: Db) {}

  get(id: string): SandboxRecord | null {
    const r = row<SandboxRow>(
      this.db.prepare("SELECT * FROM sandboxes WHERE id = ?").get(id),
    );
    return r ? mapSandbox(r) : null;
  }

  findByTask(taskId: string): SandboxRecord | null {
    const r = row<SandboxRow>(
      this.db
        .prepare(
          `SELECT * FROM sandboxes
           WHERE task_id = ? AND status != 'destroyed'
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(taskId),
    );
    return r ? mapSandbox(r) : null;
  }

  /** Latest sandbox record for a task, including destroyed ephemeral sandboxes for audit/UI trace. */
  findLatestByTask(taskId: string): SandboxRecord | null {
    const r = row<SandboxRow>(
      this.db
        .prepare(
          `SELECT * FROM sandboxes
           WHERE task_id = ?
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(taskId),
    );
    return r ? mapSandbox(r) : null;
  }

  findByInstanceRef(instanceRef: string): SandboxRecord | null {
    const r = row<SandboxRow>(
      this.db
        .prepare("SELECT * FROM sandboxes WHERE instance_ref = ? LIMIT 1")
        .get(instanceRef),
    );
    return r ? mapSandbox(r) : null;
  }

  list(filter?: { status?: SandboxStatus; environmentId?: string }): SandboxRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.environmentId) {
      clauses.push("environment_id = ?");
      params.push(filter.environmentId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return rows<SandboxRow>(
      this.db
        .prepare(`SELECT * FROM sandboxes ${where} ORDER BY updated_at DESC LIMIT 200`)
        .all(...(params as string[])),
    ).map(mapSandbox);
  }

  listLive(): SandboxRecord[] {
    return rows<SandboxRow>(
      this.db
        .prepare(
          `SELECT * FROM sandboxes
           WHERE status IN ('provisioning', 'running', 'paused')
           ORDER BY updated_at DESC`,
        )
        .all(),
    ).map(mapSandbox);
  }

  create(input: {
    id?: string;
    taskId: string;
    environmentId: string;
    provider: SandboxRecord["provider"];
    workerId?: string | null;
    instanceRef?: string | null;
    status?: SandboxStatus;
    image?: string | null;
    workspacePath: string;
    vaultIds?: string[];
  }): SandboxRecord {
    const id = input.id ?? newId("sbx");
    const now = nowIso();
    const status = input.status ?? "provisioning";
    this.db
      .prepare(
        `INSERT INTO sandboxes
         (id, task_id, environment_id, provider, worker_id, instance_ref, status, image, workspace_path, vault_ids, capabilities, lease_expires_at, last_active_at, restart_count, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, ?, 0, NULL, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.environmentId,
        input.provider,
        input.workerId ?? null,
        input.instanceRef ?? null,
        status,
        input.image ?? null,
        input.workspacePath,
        JSON.stringify(input.vaultIds ?? []),
        now,
        now,
        now,
      );
    return this.get(id)!;
  }

  update(
    id: string,
    patch: Partial<{
      workerId: string | null;
      instanceRef: string | null;
      status: SandboxStatus;
      image: string | null;
      capabilities: CliProbeResult[];
      leaseExpiresAt: string | null;
      lastActiveAt: string;
      restartCount: number;
      lastError: string | null;
    }>,
  ): SandboxRecord | null {
    const current = this.get(id);
    if (!current) return null;
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE sandboxes SET
           worker_id = ?,
           instance_ref = ?,
           status = ?,
           image = ?,
           capabilities = ?,
           lease_expires_at = ?,
           last_active_at = ?,
           restart_count = ?,
           last_error = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.workerId !== undefined ? patch.workerId : current.workerId,
        patch.instanceRef !== undefined ? patch.instanceRef : current.instanceRef,
        patch.status ?? current.status,
        patch.image !== undefined ? patch.image : current.image,
        JSON.stringify(patch.capabilities ?? current.capabilities),
        patch.leaseExpiresAt !== undefined ? patch.leaseExpiresAt : current.leaseExpiresAt,
        patch.lastActiveAt ?? current.lastActiveAt,
        patch.restartCount ?? current.restartCount,
        patch.lastError !== undefined ? patch.lastError : current.lastError,
        now,
        id,
      );
    return this.get(id);
  }

  touch(id: string): void {
    const now = nowIso();
    this.db
      .prepare("UPDATE sandboxes SET last_active_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, id);
  }
}
