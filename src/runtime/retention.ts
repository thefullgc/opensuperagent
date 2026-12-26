import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config.js";
import type { EventBus } from "../events/bus.js";
import type { WorkspaceManager } from "../execution/workspace.js";
import type { DataPaths } from "../paths.js";
import type { Store } from "../storage/index.js";

export interface RetentionReport {
  journalDeleted: number;
  blobsDeleted: number;
  operationDirsDeleted: number;
  workspacesCleaned: number;
  ranAt: string;
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * 24/7 data lifecycle manager.
 *
 * Keeps SQLite and disk footprint bounded by pruning expired journal entries,
 * unreferenced payload blobs, terminal operation logs, and expired terminal
 * task workspaces (removing git worktrees cleanly when applicable). Never
 * touches open tasks, active sessions, or referenced payload blobs.
 */
export class RetentionService {
  private timer: NodeJS.Timeout | null = null;
  private lastReport: RetentionReport | null = null;

  constructor(
    private readonly store: Store,
    private readonly paths: DataPaths,
    private readonly config: AppConfig,
    private readonly workspaces: WorkspaceManager,
    private readonly events: EventBus,
  ) {}

  get latestReport(): RetentionReport | null {
    return this.lastReport;
  }

  start(): void {
    const hours = this.config.retention.gc_interval_hours;
    if (this.timer || hours <= 0) return;
    this.timer = setInterval(() => {
      try {
        this.runOnce();
      } catch (err) {
        console.error("[retention] gc failed", err);
      }
    }, hours * 3600 * 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  runOnce(nowMs = Date.now()): RetentionReport {
    const ret = this.config.retention;
    const journalCutoff = new Date(nowMs - ret.journal_days * DAY_MS).toISOString();
    const blobCutoffMs = nowMs - ret.blob_days * DAY_MS;
    const opCutoff = new Date(nowMs - ret.operation_log_days * DAY_MS).toISOString();
    const taskCutoff = new Date(nowMs - ret.completed_task_days * DAY_MS).toISOString();

    // 1. Prune old journal rows while always preserving the latest 200 rows.
    const journalDeleted = Number(
      this.store.db
        .prepare(
          `DELETE FROM journal
           WHERE created_at < ?
             AND id NOT IN (SELECT id FROM journal ORDER BY created_at DESC LIMIT 200)`,
        )
        .run(journalCutoff).changes,
    );

    // 2. Prune unreferenced blobs older than blob_days.
    let blobsDeleted = 0;
    if (existsSync(this.paths.blobs)) {
      const referenced = new Set<string>();
      for (const row of this.store.db
        .prepare("SELECT payload_ref FROM triggers WHERE payload_ref IS NOT NULL")
        .all() as { payload_ref: string }[]) {
        referenced.add(row.payload_ref);
      }
      for (const row of this.store.db
        .prepare("SELECT payload_ref FROM thread_events WHERE payload_ref IS NOT NULL")
        .all() as { payload_ref: string }[]) {
        referenced.add(row.payload_ref);
      }
      for (const entry of readdirSync(this.paths.blobs)) {
        if (referenced.has(entry)) continue;
        const full = join(this.paths.blobs, entry);
        try {
          const st = statSync(full);
          if (st.isFile() && st.mtimeMs < blobCutoffMs) {
            rmSync(full, { force: true });
            blobsDeleted += 1;
          }
        } catch {
          /* ignore concurrent removal */
        }
      }
    }

    // 3. Prune terminal operation log directories older than operation_log_days.
    let operationDirsDeleted = 0;
    const oldOps = this.store.db
      .prepare(
        `SELECT id FROM operations
         WHERE status IN ('succeeded', 'failed', 'cancelled')
           AND updated_at < ?`,
      )
      .all(opCutoff) as { id: string }[];
    for (const op of oldOps) {
      const dir = this.paths.operationDir(op.id);
      if (existsSync(dir)) {
        try {
          rmSync(dir, { recursive: true, force: true });
          operationDirsDeleted += 1;
        } catch {
          /* ignore */
        }
      }
    }

    // 4. Prune expired terminal task workspaces (never open tasks).
    let workspacesCleaned = 0;
    const oldTasks = this.store.db
      .prepare(
        `SELECT id, workspace_path, repo_id FROM tasks
         WHERE status IN ('completed', 'failed', 'cancelled')
           AND updated_at < ?`,
      )
      .all(taskCutoff) as {
      id: string;
      workspace_path: string;
      repo_id: string | null;
    }[];
    for (const task of oldTasks) {
      const wsDir = this.paths.workspace(task.id);
      if (!existsSync(wsDir)) continue;
      if (task.repo_id) {
        const repo = this.store.repositories.get(task.repo_id);
        if (repo) {
          this.workspaces.removeWorktree(repo.cachePath, task.workspace_path);
        }
      }
      try {
        rmSync(wsDir, { recursive: true, force: true });
        workspacesCleaned += 1;
      } catch {
        /* ignore */
      }
    }

    try {
      this.store.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {
      /* best effort */
    }

    const report: RetentionReport = {
      journalDeleted,
      blobsDeleted,
      operationDirsDeleted,
      workspacesCleaned,
      ranAt: new Date(nowMs).toISOString(),
    };
    this.lastReport = report;
    if (
      journalDeleted > 0 ||
      blobsDeleted > 0 ||
      operationDirsDeleted > 0 ||
      workspacesCleaned > 0
    ) {
      this.events.emit({
        scope: "system",
        kind: "gc",
        summary: `GC reclaimed journal=${journalDeleted} blobs=${blobsDeleted} ops=${operationDirsDeleted} workspaces=${workspacesCleaned}`,
        payload: report,
      });
    }
    return report;
  }
}
