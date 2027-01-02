import type { Db } from "../db.js";
import { row, rows } from "../db.js";
import type {
  RuntimeWorkerRecord,
  RuntimeWorkerStatus,
  WorkItemKind,
  WorkItemRecord,
  WorkItemStatus,
} from "../../types.js";
import { newId, nowIso } from "../../ids.js";

interface WorkerRow {
  id: string;
  name: string;
  mode: string;
  status: string;
  labels: string;
  capacity: number;
  active_leases: number;
  last_heartbeat_at: string;
  metadata: string;
  created_at: string;
  updated_at: string;
}

interface WorkItemRow {
  id: string;
  sandbox_id: string;
  task_id: string;
  environment_id: string;
  kind: string;
  payload: string;
  status: string;
  worker_id: string | null;
  lease_expires_at: string | null;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

function mapWorker(r: WorkerRow): RuntimeWorkerRecord {
  return {
    id: r.id,
    name: r.name,
    mode: r.mode as RuntimeWorkerRecord["mode"],
    status: r.status as RuntimeWorkerStatus,
    labels: JSON.parse(r.labels) as Record<string, string>,
    capacity: r.capacity,
    activeLeases: r.active_leases,
    lastHeartbeatAt: r.last_heartbeat_at,
    metadata: JSON.parse(r.metadata) as Record<string, unknown>,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapWorkItem(r: WorkItemRow): WorkItemRecord {
  return {
    id: r.id,
    sandboxId: r.sandbox_id,
    taskId: r.task_id,
    environmentId: r.environment_id,
    kind: r.kind as WorkItemKind,
    payload: JSON.parse(r.payload) as Record<string, unknown>,
    status: r.status as WorkItemStatus,
    workerId: r.worker_id,
    leaseExpiresAt: r.lease_expires_at,
    result: r.result ? (JSON.parse(r.result) as unknown) : null,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class RuntimeWorkerRepo {
  constructor(private readonly db: Db) {}

  registerWorker(input: {
    id?: string;
    name: string;
    mode: "local" | "remote";
    labels?: Record<string, string>;
    capacity?: number;
    metadata?: Record<string, unknown>;
  }): RuntimeWorkerRecord {
    const id = input.id ?? newId("wrk");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO runtime_workers
         (id, name, mode, status, labels, capacity, active_leases, last_heartbeat_at, metadata, created_at, updated_at)
         VALUES (?, ?, ?, 'online', ?, ?, 0, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           mode = excluded.mode,
           status = 'online',
           labels = excluded.labels,
           capacity = excluded.capacity,
           last_heartbeat_at = excluded.last_heartbeat_at,
           metadata = excluded.metadata,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.name,
        input.mode,
        JSON.stringify(input.labels ?? {}),
        input.capacity ?? 4,
        now,
        JSON.stringify(input.metadata ?? {}),
        now,
        now,
      );
    return this.getWorker(id)!;
  }

  getWorker(id: string): RuntimeWorkerRecord | null {
    const r = row<WorkerRow>(
      this.db.prepare("SELECT * FROM runtime_workers WHERE id = ?").get(id),
    );
    return r ? mapWorker(r) : null;
  }

  listWorkers(): RuntimeWorkerRecord[] {
    return rows<WorkerRow>(
      this.db.prepare("SELECT * FROM runtime_workers ORDER BY mode, name").all(),
    ).map(mapWorker);
  }

  heartbeatWorker(
    id: string,
    activeLeases?: number,
    metadata?: Record<string, unknown>,
  ): RuntimeWorkerRecord | null {
    const existing = this.getWorker(id);
    if (!existing) return null;
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE runtime_workers
         SET status = CASE WHEN status = 'draining' THEN 'draining' ELSE 'online' END,
             active_leases = ?,
             last_heartbeat_at = ?,
             metadata = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        activeLeases ?? existing.activeLeases,
        now,
        JSON.stringify(metadata ?? existing.metadata),
        now,
        id,
      );
    return this.getWorker(id);
  }

  setWorkerStatus(id: string, status: RuntimeWorkerStatus): boolean {
    const res = this.db
      .prepare("UPDATE runtime_workers SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, nowIso(), id);
    return Number(res.changes) > 0;
  }

  markStaleWorkersOffline(staleAfterMs: number): RuntimeWorkerRecord[] {
    const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
    const stale = rows<WorkerRow>(
      this.db
        .prepare(
          `SELECT * FROM runtime_workers
           WHERE status = 'online' AND mode = 'remote' AND last_heartbeat_at < ?`,
        )
        .all(cutoff),
    ).map(mapWorker);
    if (stale.length > 0) {
      this.db
        .prepare(
          `UPDATE runtime_workers SET status = 'offline', updated_at = ?
           WHERE status = 'online' AND mode = 'remote' AND last_heartbeat_at < ?`,
        )
        .run(nowIso(), cutoff);
    }
    return stale;
  }

  deleteWorker(id: string): boolean {
    const res = this.db.prepare("DELETE FROM runtime_workers WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  // --- Work Items (Pull-based Work Queue + Lease) ---

  enqueueWorkItem(input: {
    sandboxId: string;
    taskId: string;
    environmentId: string;
    kind: WorkItemKind;
    payload: Record<string, unknown>;
    workerId?: string | null;
  }): WorkItemRecord {
    const id = newId("wi");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO runtime_work_items
         (id, sandbox_id, task_id, environment_id, kind, payload, status, worker_id, lease_expires_at, result, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        input.sandboxId,
        input.taskId,
        input.environmentId,
        input.kind,
        JSON.stringify(input.payload),
        input.workerId ?? null,
        now,
        now,
      );
    return this.getWorkItem(id)!;
  }

  getWorkItem(id: string): WorkItemRecord | null {
    const r = row<WorkItemRow>(
      this.db.prepare("SELECT * FROM runtime_work_items WHERE id = ?").get(id),
    );
    return r ? mapWorkItem(r) : null;
  }

  listQueuedWorkItems(workerId?: string): WorkItemRecord[] {
    if (workerId) {
      return rows<WorkItemRow>(
        this.db
          .prepare(
            `SELECT * FROM runtime_work_items
             WHERE status = 'queued' AND (worker_id IS NULL OR worker_id = ?)
             ORDER BY created_at ASC LIMIT 200`,
          )
          .all(workerId),
      ).map(mapWorkItem);
    }
    return rows<WorkItemRow>(
      this.db
        .prepare(
          "SELECT * FROM runtime_work_items WHERE status = 'queued' ORDER BY created_at ASC LIMIT 200",
        )
        .all(),
    ).map(mapWorkItem);
  }

  countLeasedForWorker(workerId: string): number {
    const r = row<{ n: number }>(
      this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM runtime_work_items WHERE status = 'leased' AND worker_id = ?",
        )
        .get(workerId),
    );
    return Number(r?.n ?? 0);
  }

  cancelAllPendingWorkItems(): number {
    const res = this.db
      .prepare(
        `UPDATE runtime_work_items
         SET status = 'cancelled', payload = '{}', updated_at = ?
         WHERE status IN ('queued', 'leased')`,
      )
      .run(nowIso());
    return Number(res.changes);
  }

  claimWorkItem(
    workId: string,
    workerId: string,
    leaseTtlMs: number,
  ): WorkItemRecord | null {
    const now = nowIso();
    const expiresAt = new Date(Date.now() + leaseTtlMs).toISOString();
    const res = this.db
      .prepare(
        `UPDATE runtime_work_items
         SET status = 'leased', worker_id = ?, lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(workerId, expiresAt, now, workId);
    if (Number(res.changes) === 0) return null;
    return this.getWorkItem(workId);
  }

  renewWorkLease(workId: string, workerId: string, leaseTtlMs: number): boolean {
    const expiresAt = new Date(Date.now() + leaseTtlMs).toISOString();
    const res = this.db
      .prepare(
        `UPDATE runtime_work_items
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND worker_id = ? AND status = 'leased'`,
      )
      .run(expiresAt, nowIso(), workId, workerId);
    return Number(res.changes) > 0;
  }

  completeWorkItem(workId: string, result: unknown, workerId?: string): boolean {
    const res = workerId
      ? this.db
          .prepare(
            `UPDATE runtime_work_items
             SET status = 'completed', payload = '{}', result = ?, error = NULL, updated_at = ?
             WHERE id = ? AND worker_id = ? AND status = 'leased'`,
          )
          .run(JSON.stringify(result ?? {}), nowIso(), workId, workerId)
      : this.db
          .prepare(
            `UPDATE runtime_work_items
             SET status = 'completed', payload = '{}', result = ?, error = NULL, updated_at = ?
             WHERE id = ? AND status IN ('queued', 'leased')`,
          )
          .run(JSON.stringify(result ?? {}), nowIso(), workId);
    return Number(res.changes) > 0;
  }

  failWorkItem(workId: string, error: string, workerId?: string): boolean {
    const res = workerId
      ? this.db
          .prepare(
            `UPDATE runtime_work_items
             SET status = 'failed', payload = '{}', error = ?, updated_at = ?
             WHERE id = ? AND worker_id = ? AND status = 'leased'`,
          )
          .run(error.slice(0, 4000), nowIso(), workId, workerId)
      : this.db
          .prepare(
            `UPDATE runtime_work_items
             SET status = 'failed', payload = '{}', error = ?, updated_at = ?
             WHERE id = ? AND status IN ('queued', 'leased')`,
          )
          .run(error.slice(0, 4000), nowIso(), workId);
    return Number(res.changes) > 0;
  }

  cancelWorkItem(workId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE runtime_work_items
         SET status = 'cancelled', payload = '{}', updated_at = ?
         WHERE id = ? AND status IN ('queued', 'leased')`,
      )
      .run(nowIso(), workId);
    return Number(res.changes) > 0;
  }

  /** Re-queue or fail leased items whose worker lease has expired. */
  findExpiredLeases(): WorkItemRecord[] {
    const now = nowIso();
    return rows<WorkItemRow>(
      this.db
        .prepare(
          `SELECT * FROM runtime_work_items
           WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
        )
        .all(now),
    ).map(mapWorkItem);
  }
}
