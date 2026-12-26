import type { Db } from "../db.js";
import { row, rows } from "../db.js";
import type {
  DependencyCondition,
  SubscriptionRole,
  Task,
  TaskDependency,
  TaskResult,
  TaskStatus,
  WorkerDefinitionSpec,
} from "../../types.js";
import type { ThreadRepo } from "./threads.js";
import { newId, nowIso } from "../../ids.js";

interface TaskRow {
  id: string;
  owner_id: string;
  objective: string;
  definition: string;
  origin_trigger_id: string;
  workspace_path: string;
  branch: string | null;
  status: string;
  result: string | null;
  parent_task_id: string | null;
  repo_id: string | null;
  metadata: string | null;
  created_at: string;
  updated_at: string;
}

interface TaskDepRow {
  task_id: string;
  depends_on_task_id: string;
  condition: string;
  created_at: string;
}

function mapTask(r: TaskRow): Task {
  return {
    id: r.id,
    ownerId: r.owner_id,
    objective: r.objective,
    definition: JSON.parse(r.definition) as WorkerDefinitionSpec,
    originTriggerId: r.origin_trigger_id,
    workspacePath: r.workspace_path,
    branch: r.branch,
    status: r.status as TaskStatus,
    result: r.result ? (JSON.parse(r.result) as TaskResult) : null,
    parentTaskId: r.parent_task_id ?? null,
    repoId: r.repo_id ?? null,
    metadata: r.metadata
      ? (JSON.parse(r.metadata) as Record<string, unknown>)
      : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapDep(r: TaskDepRow): TaskDependency {
  return {
    taskId: r.task_id,
    dependsOnTaskId: r.depends_on_task_id,
    condition: (r.condition === "settled"
      ? "settled"
      : "completed") as DependencyCondition,
    createdAt: r.created_at,
  };
}

const OPEN_STATUSES: TaskStatus[] = ["pending", "active", "waiting"];

export class TaskRepo {
  constructor(
    private readonly db: Db,
    private readonly threads?: ThreadRepo,
  ) {}

  get(id: string): Task | null {
    const r = row<TaskRow>(
      this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id),
    );
    return r ? mapTask(r) : null;
  }

  insert(input: {
    ownerId: string;
    objective: string;
    definition: WorkerDefinitionSpec;
    originTriggerId: string;
    workspacePath: string;
    branch?: string | null;
    status?: TaskStatus;
    parentTaskId?: string | null;
    repoId?: string | null;
    metadata?: Record<string, unknown> | null;
  }): Task {
    const id = newId("task");
    const now = nowIso();
    const status = input.status ?? "pending";
    this.db
      .prepare(
        `INSERT INTO tasks
         (id, owner_id, objective, definition, origin_trigger_id, workspace_path, branch, status, result, parent_task_id, repo_id, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        input.objective,
        JSON.stringify(input.definition),
        input.originTriggerId,
        input.workspacePath,
        input.branch ?? null,
        status,
        input.parentTaskId ?? null,
        input.repoId ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now,
        now,
      );
    return {
      id,
      ownerId: input.ownerId,
      objective: input.objective,
      definition: input.definition,
      originTriggerId: input.originTriggerId,
      workspacePath: input.workspacePath,
      branch: input.branch ?? null,
      status,
      result: null,
      parentTaskId: input.parentTaskId ?? null,
      repoId: input.repoId ?? null,
      metadata: input.metadata ?? null,
      createdAt: now,
      updatedAt: now,
    };
  }

  transition(id: string, from: TaskStatus, to: TaskStatus): boolean {
    const result = this.db
      .prepare(
        "UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = ?",
      )
      .run(to, nowIso(), id, from);
    return Number(result.changes) > 0;
  }

  retry(id: string): boolean {
    const result = this.db.prepare(
      "UPDATE tasks SET status = 'pending', result = NULL, updated_at = ? WHERE id = ? AND status = 'failed'",
    ).run(nowIso(), id);
    return Number(result.changes) > 0;
  }

  /**
   * Reopen a finished Task so the next message on its Thread continues the same
   * work instead of starting a second Task with a rewritten objective. The
   * previous result is kept until the next submission replaces it.
   * `cancelled` stays terminal: it records a deliberate stop.
   */
  revive(id: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE tasks SET status = 'pending', updated_at = ? WHERE id = ? AND status IN ('completed', 'failed')",
      )
      .run(nowIso(), id);
    return Number(result.changes) > 0;
  }

  complete(
    id: string,
    from: TaskStatus[],
    to: TaskStatus,
    result: TaskResult,
  ): boolean {
    const placeholders = from.map(() => "?").join(",");
    const res = this.db
      .prepare(
        `UPDATE tasks SET status = ?, result = ?, updated_at = ?
         WHERE id = ? AND status IN (${placeholders})`,
      )
      .run(to, JSON.stringify(result), nowIso(), id, ...from);
    return Number(res.changes) > 0;
  }

  list(filter?: { status?: TaskStatus }): Task[] {
    if (filter?.status) {
      return rows<TaskRow>(
        this.db
          .prepare(
            "SELECT * FROM tasks WHERE status = ? ORDER BY created_at DESC",
          )
          .all(filter.status),
      ).map(mapTask);
    }
    return rows<TaskRow>(
      this.db.prepare("SELECT * FROM tasks ORDER BY created_at DESC").all(),
    ).map(mapTask);
  }

  listOpen(): Task[] {
    const placeholders = OPEN_STATUSES.map(() => "?").join(",");
    return rows<TaskRow>(
      this.db
        .prepare(
          `SELECT * FROM tasks WHERE status IN (${placeholders}) ORDER BY created_at`,
        )
        .all(...OPEN_STATUSES),
    ).map(mapTask);
  }

  countActive(): number {
    const r = row<{ c: number }>(
      this.db
        .prepare(
          "SELECT COUNT(*) AS c FROM tasks WHERE status IN ('pending', 'active')",
        )
        .get(),
    );
    return Number(r?.c ?? 0);
  }

  /**
   * Subscribe a Task to a Thread.
   *
   * The first subscriber becomes the executor unless a role is explicitly
   * requested. Later subscribers default to observer; multi-executor Threads
   * require an explicit `role: "executor"` (Router does this when it assigns a
   * trigger to an existing Task).
   */
  addSubscription(
    taskId: string,
    threadId: string,
    requestedRole?: SubscriptionRole,
  ): SubscriptionRole {
    this.threads?.ensure({
      id: threadId,
      source: "system",
      externalKey: threadId,
    });
    const existing = row<{ role: string }>(
      this.db
        .prepare(
          "SELECT role FROM subscriptions WHERE task_id = ? AND thread_id = ?",
        )
        .get(taskId, threadId),
    );
    if (existing) {
      if (requestedRole === "executor" && existing.role !== "executor") {
        this.db
          .prepare(
            "UPDATE subscriptions SET role = 'executor' WHERE task_id = ? AND thread_id = ?",
          )
          .run(taskId, threadId);
        this.threads?.claimOwner(threadId, taskId);
        return "executor";
      }
      return existing.role as SubscriptionRole;
    }

    const hasExecutor = row<{ x: number }>(
      this.db
        .prepare(
          `SELECT 1 AS x
           FROM subscriptions s
           JOIN tasks t ON t.id = s.task_id
           WHERE s.thread_id = ? AND s.role = 'executor'
             AND t.status IN ('pending', 'active', 'waiting')
           LIMIT 1`,
        )
        .get(threadId),
    );
    const role: SubscriptionRole =
      requestedRole ?? (hasExecutor ? "observer" : "executor");
    this.db
      .prepare(
        "INSERT INTO subscriptions (task_id, thread_id, role, cursor_seq) VALUES (?, ?, ?, 0)",
      )
      .run(taskId, threadId, role);
    if (role === "executor") this.threads?.claimOwner(threadId, taskId);
    return role;
  }

  isExecutor(taskId: string): boolean {
    return !!row<{ x: number }>(
      this.db
        .prepare(
          "SELECT 1 AS x FROM subscriptions WHERE task_id = ? AND role = 'executor' LIMIT 1",
        )
        .get(taskId),
    );
  }

  hasSubscription(taskId: string): boolean {
    return !!row<{ x: number }>(
      this.db
        .prepare("SELECT 1 AS x FROM subscriptions WHERE task_id = ? LIMIT 1")
        .get(taskId),
    );
  }

  advanceCursor(taskId: string, threadId: string, seq: number): void {
    this.db
      .prepare(
        `UPDATE subscriptions
         SET cursor_seq = CASE WHEN cursor_seq < ? THEN ? ELSE cursor_seq END
         WHERE task_id = ? AND thread_id = ?`,
      )
      .run(seq, seq, taskId, threadId);
  }

  findOpenByThread(threadId: string): Task[] {
    return this.findOpenByRole(threadId, "executor");
  }

  findOpenObserversByThread(threadId: string): Task[] {
    return this.findOpenByRole(threadId, "observer");
  }

  private findOpenByRole(
    threadId: string,
    role: SubscriptionRole,
  ): Task[] {
    const placeholders = OPEN_STATUSES.map(() => "?").join(",");
    return rows<TaskRow>(
      this.db
        .prepare(
          `SELECT t.* FROM tasks t
           JOIN subscriptions s ON s.task_id = t.id
           WHERE s.thread_id = ? AND s.role = ? AND t.status IN (${placeholders})
           ORDER BY t.created_at, t.id`,
        )
        .all(threadId, role, ...OPEN_STATUSES),
    ).map(mapTask);
  }

  isTerminal(status: TaskStatus): boolean {
    return (
      status === "completed" || status === "failed" || status === "cancelled"
    );
  }

  /** Add a directed DAG edge: `taskId` waits on `dependsOnTaskId`. Rejects cycles. */
  addDependency(
    taskId: string,
    dependsOnTaskId: string,
    condition: DependencyCondition = "completed",
  ): TaskDependency {
    if (taskId === dependsOnTaskId) {
      throw new Error(`Task ${taskId} cannot depend on itself`);
    }
    if (!this.get(taskId)) {
      throw new Error(`Task not found: ${taskId}`);
    }
    if (!this.get(dependsOnTaskId)) {
      throw new Error(`Upstream dependency task not found: ${dependsOnTaskId}`);
    }
    // Cycle check: if `taskId` is reachable from `dependsOnTaskId` by walking
    // upstream dependencies, adding `taskId -> dependsOnTaskId` forms a cycle.
    const visited = new Set<string>();
    const stack = [dependsOnTaskId];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === taskId) {
        throw new Error(
          `Cycle detected in task DAG: ${taskId} -> ${dependsOnTaskId}`,
        );
      }
      if (visited.has(current)) continue;
      visited.add(current);
      for (const dep of this.listDependencies(current)) {
        stack.push(dep.dependsOnTaskId);
      }
    }
    const now = nowIso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO task_dependencies
         (task_id, depends_on_task_id, condition, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(taskId, dependsOnTaskId, condition, now);
    const saved = row<TaskDepRow>(
      this.db
        .prepare(
          "SELECT * FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?",
        )
        .get(taskId, dependsOnTaskId),
    )!;
    return mapDep(saved);
  }

  listDependencies(taskId: string): TaskDependency[] {
    return rows<TaskDepRow>(
      this.db
        .prepare(
          "SELECT * FROM task_dependencies WHERE task_id = ? ORDER BY created_at",
        )
        .all(taskId),
    ).map(mapDep);
  }

  listDependents(dependsOnTaskId: string): TaskDependency[] {
    return rows<TaskDepRow>(
      this.db
        .prepare(
          "SELECT * FROM task_dependencies WHERE depends_on_task_id = ? ORDER BY created_at",
        )
        .all(dependsOnTaskId),
    ).map(mapDep);
  }

  hasUnsatisfiedDependencies(taskId: string): boolean {
    const r = row<{ x: number }>(
      this.db
        .prepare(
          `SELECT 1 AS x
           FROM task_dependencies d
           JOIN tasks upstream ON upstream.id = d.depends_on_task_id
           WHERE d.task_id = ?
             AND (
               (d.condition = 'completed' AND upstream.status != 'completed')
               OR (d.condition = 'settled' AND upstream.status NOT IN ('completed', 'failed', 'cancelled'))
             )
           LIMIT 1`,
        )
        .get(taskId),
    );
    return !!r;
  }

  listChildren(parentTaskId: string): Task[] {
    return rows<TaskRow>(
      this.db
        .prepare(
          "SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY created_at, id",
        )
        .all(parentTaskId),
    ).map(mapTask);
  }

  listOpenChildren(parentTaskId: string): Task[] {
    const placeholders = OPEN_STATUSES.map(() => "?").join(",");
    return rows<TaskRow>(
      this.db
        .prepare(
          `SELECT * FROM tasks
           WHERE parent_task_id = ? AND status IN (${placeholders})
           ORDER BY created_at, id`,
        )
        .all(parentTaskId, ...OPEN_STATUSES),
    ).map(mapTask);
  }

  listDescendantIds(rootTaskId: string): string[] {
    const result: string[] = [];
    const seen = new Set<string>([rootTaskId]);
    const queue = [rootTaskId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const child of this.listChildren(current)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        result.push(child.id);
        queue.push(child.id);
      }
    }
    return result;
  }

  listThreadIds(taskId: string): string[] {
    return rows<{ thread_id: string }>(
      this.db
        .prepare(
          "SELECT thread_id FROM subscriptions WHERE task_id = ? ORDER BY thread_id",
        )
        .all(taskId),
    ).map((r) => r.thread_id);
  }

  /** Collect the full connected DAG (hierarchy + dependency edges) around `taskId`. */
  getDag(taskId: string): {
    rootTaskId: string;
    tasks: Task[];
    edges: TaskDependency[];
  } | null {
    const anchor = this.get(taskId);
    if (!anchor) return null;
    let root = anchor;
    const walked = new Set<string>([root.id]);
    while (root.parentTaskId && !walked.has(root.parentTaskId)) {
      const parent = this.get(root.parentTaskId);
      if (!parent) break;
      walked.add(parent.id);
      root = parent;
    }

    const ids = new Set<string>([root.id]);
    const queue = [root.id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const neighbors = [
        ...this.listChildren(current).map((t) => t.id),
        ...this.listDependencies(current).map((d) => d.dependsOnTaskId),
        ...this.listDependents(current).map((d) => d.taskId),
      ];
      const currentTask = this.get(current);
      if (currentTask?.parentTaskId) neighbors.push(currentTask.parentTaskId);
      for (const n of neighbors) {
        if (!ids.has(n)) {
          ids.add(n);
          queue.push(n);
        }
      }
    }

    const tasks: Task[] = [];
    const edges: TaskDependency[] = [];
    for (const id of ids) {
      const t = this.get(id);
      if (t) tasks.push(t);
      for (const dep of this.listDependencies(id)) {
        if (ids.has(dep.dependsOnTaskId)) edges.push(dep);
      }
    }
    tasks.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    return { rootTaskId: root.id, tasks, edges };
  }
}
