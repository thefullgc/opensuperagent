import { validateAgentTools } from "../agent/definition.js";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Store } from "../storage/index.js";
import type { DataPaths } from "../paths.js";
import type { DeliveryService } from "../delivery/index.js";
import type { WorkspaceManager } from "../execution/workspace.js";
import { snapshotSkillsForTask } from "../catalog/index.js";
import type {
  Task,
  AgentDefinitionSpec,
} from "../types.js";
import { nowIso } from "../ids.js";

/**
 * Router side-effecting tools.
 * Each call is idempotent via tool_actions (session_id, tool_call_id).
 */
export class RouterTools {
  constructor(
    private readonly store: Store,
    private readonly paths: DataPaths,
    private readonly delivery: DeliveryService,
    private readonly workspaces: WorkspaceManager,
    private readonly onStop?: (
      taskId: string,
      operationId: string | null,
    ) => void,
    private readonly definitions?: {
      get(id: string): AgentDefinitionSpec | null;
      list(): AgentDefinitionSpec[];
    },
    private readonly opts?: {
      getRepoAuth?: (repoId: string) => { token?: string; sshKey?: string } | undefined;
      onTaskSettled?: (taskId: string) => void;
      acknowledgeFeishu?: () => boolean;
    },
  ) {}

  listTasks(): Task[] {
    return this.store.tasks.listOpen();
  }

  readTask(taskId: string): Task | null {
    return this.store.tasks.get(taskId);
  }

  readTrigger(triggerId: string) {
    return this.store.triggers.get(triggerId);
  }

  startTask(input: {
    sessionId: string;
    toolCallId: string;
    runId: string;
    triggerIds: string[];
    definition: string;
    objective: string;
    ownerId?: string;
    parentTaskId?: string | null;
    repoId?: string | null;
    branch?: string | null;
    inheritObserverThreadsFromTaskId?: string | null;
  }): { taskId: string; created: boolean } {
    const existing = this.store.toolActions.get(
      input.sessionId,
      input.toolCallId,
    );
    if (existing) {
      return existing.result as { taskId: string; created: boolean };
    }

    const scheduled = input.triggerIds.map((id) =>
      this.store.db.prepare("SELECT repo_id FROM schedule_runs WHERE trigger_id=?").get(id),
    ).filter((row) => !!row);
    if (scheduled.length && input.triggerIds.length !== 1)
      throw new Error("Dispatch scheduled inputs individually");
    const pinnedRepo = scheduled[0]?.repo_id;
    if (typeof pinnedRepo === "string") input = { ...input, repoId: pinnedRepo };

    // Delegations have their own internal trigger. Replayed user inputs reuse their lead.
    if (!input.parentTaskId) {
      for (const tid of input.triggerIds) {
        const prior = this.findTaskForTrigger(tid);
        if (prior) {
          const result = { taskId: prior.id, created: false };
          this.store.toolActions.recordOrGet({
            sessionId: input.sessionId,
            toolCallId: input.toolCallId,
            runId: input.runId,
            tool: "start_task",
            result,
          });
          return result;
        }
      }
    }

    const active = this.definitions?.list() ?? this.store.catalog.listActiveDefinitions();
    const def =
      this.definitions?.get(input.definition) ??
      this.store.catalog.getDefinition(input.definition);
    if (!def || !active.some((d) => d.id === input.definition)) {
      throw new Error(
        `Unknown or inactive agent definition: ${input.definition}`,
      );
    }

    validateAgentTools(def);

    if (input.parentTaskId) {
      const parent = this.store.tasks.get(input.parentTaskId);
      if (!parent || this.store.tasks.isTerminal(parent.status))
        throw new Error(`Parent task not open: ${input.parentTaskId}`);
    }
    if (input.repoId && !this.store.repositories.get(input.repoId)) {
      throw new Error(`Unknown repository: ${input.repoId}`);
    }

    const primaryTriggerId = input.triggerIds[0];
    if (!primaryTriggerId) {
      throw new Error("start_task requires at least one triggerId");
    }
    const primary = this.store.triggers.get(primaryTriggerId);
    if (!primary) throw new Error(`Trigger not found: ${primaryTriggerId}`);

    // Messages that arrived in one new conversation before its first Task was
    // created must not fork into duplicate Agents just because Router batched them.
    const conversation =
      !input.parentTaskId && primary.threadId
        ? this.store.tasks.findOpenByThread(primary.threadId)
        : [];
    const previous = conversation.length === 1 ? conversation[0] : undefined;
    if (previous && primary.createdAt <= previous.createdAt) {
      this.store.transaction(() => {
        for (const triggerId of input.triggerIds)
          this.store.inbox.insertOrGet({ target: previous.id, triggerId });
        this.store.toolActions.recordOrGet({
          sessionId: input.sessionId,
          toolCallId: input.toolCallId,
          runId: input.runId,
          tool: "start_task",
          result: { taskId: previous.id, created: false },
        });
      });
      return { taskId: previous.id, created: false };
    }

    const result = this.store.transaction(() => {
      const task = this.createTaskRecord({
        ownerId: input.ownerId ?? primary.actorId ?? "owner",
        objective: input.objective,
        definition: def,
        originTriggerId: primaryTriggerId,
        parentTaskId: input.parentTaskId ?? null,
        repoId: input.repoId ?? null,
        branch: input.branch ?? null,
      });

      if (input.inheritObserverThreadsFromTaskId) {
        for (const threadId of this.store.tasks.listThreadIds(
          input.inheritObserverThreadsFromTaskId,
        )) {
          this.store.tasks.addSubscription(task.id, threadId, "observer");
        }
      } else if (!input.parentTaskId && primary.threadId) {
        this.store.tasks.addSubscription(task.id, primary.threadId, "executor");
      }

      for (const tid of input.triggerIds) {
        this.store.inbox.insertOrGet({ target: task.id, triggerId: tid });
      }

      if (!input.parentTaskId && primary.source === "feishu" && primary.threadId &&
          this.opts?.acknowledgeFeishu?.()) {
        this.delivery.enqueue({
          channel: "feishu",
          target: primary.threadId,
          content: `已接单 #${task.id.replace(/^task_/, "").slice(0,8)}，可以在本话题补充要求。完成后我会在这里回复。`,
          idempotencyKey: `receipt:${primary.id}`,
        });
      }
      return { taskId: task.id, created: true };
    });

    this.store.toolActions.recordOrGet({
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      runId: input.runId,
      tool: "start_task",
      result,
    });
    return result;
  }

  sendToTask(input: {
    sessionId: string;
    toolCallId: string;
    runId: string;
    taskId: string;
    triggerIds: string[];
    steer?: boolean;
  }): { ok: boolean; reason?: string } {
    const existing = this.store.toolActions.get(
      input.sessionId,
      input.toolCallId,
    );
    if (existing) return existing.result as { ok: boolean; reason?: string };

    if (input.triggerIds.some((id) =>
      this.store.db.prepare("SELECT 1 FROM schedule_runs WHERE trigger_id=?").get(id)))
      return { ok: false, reason: "Start a separate task for a scheduled input" };
    const task = this.store.tasks.get(input.taskId);
    if (!task || this.store.tasks.isTerminal(task.status)) {
      const result = { ok: false, reason: "task not open" };
      this.store.toolActions.recordOrGet({
        sessionId: input.sessionId,
        toolCallId: input.toolCallId,
        runId: input.runId,
        tool: "send_to_task",
        result,
      });
      return result;
    }

    this.store.transaction(() => {
      for (const tid of input.triggerIds) {
        this.store.inbox.insertOrGet({
          target: task.id,
          triggerId: tid,
          steer: input.steer,
        });
        const trigger = this.store.triggers.get(tid);
        if (trigger?.threadId)
          this.store.tasks.addSubscription(task.id, trigger.threadId, "executor");
      }
    });

    const result = { ok: true };
    this.store.toolActions.recordOrGet({
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      runId: input.runId,
      tool: "send_to_task",
      result,
    });
    return result;
  }

  stopTask(input: {
    sessionId: string;
    toolCallId: string;
    runId: string;
    taskId: string;
  }): { ok: boolean } {
    const existing = this.store.toolActions.get(
      input.sessionId,
      input.toolCallId,
    );
    if (existing) return existing.result as { ok: boolean };

    const task = this.store.tasks.get(input.taskId);
    const stopped: { taskId: string; operationId: string | null }[] = [];
    if (task && !this.store.tasks.isTerminal(task.status)) {
      const toCancel = [
        task.id,
        ...this.store.tasks.listDescendantIds(task.id),
      ];
      this.store.transaction(() => {
        for (const id of toCancel) {
          const target = this.store.tasks.get(id);
          if (!target || this.store.tasks.isTerminal(target.status)) continue;
          const activeOp = this.store.operations.findActiveForTask(id);
          this.store.tasks.transition(id, target.status, "cancelled");
          this.store.inbox.cancelPending(id);
          if (activeOp) {
            this.store.operations.finish(
              activeOp.id,
              ["pending", "running"],
              "cancelled",
              null,
            );
          }
          stopped.push({ taskId: id, operationId: activeOp?.id ?? null });
        }
      });
      for (const item of stopped) {
        this.onStop?.(item.taskId, item.operationId);
      }
      for (const item of stopped) {
        this.opts?.onTaskSettled?.(item.taskId);
      }
    }

    const result = { ok: true };
    this.store.toolActions.recordOrGet({
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      runId: input.runId,
      tool: "stop_task",
      result,
    });
    return result;
  }

  reply(input: {
    sessionId: string;
    toolCallId: string;
    runId: string;
    triggerId: string;
    content: string;
  }): { deliveryId: string } {
    const existing = this.store.toolActions.get(
      input.sessionId,
      input.toolCallId,
    );
    if (existing) return existing.result as { deliveryId: string };

    const trigger = this.store.triggers.get(input.triggerId);
    if (!trigger) throw new Error(`Trigger not found: ${input.triggerId}`);

    const delivery = this.delivery.enqueue({
      channel: trigger.source === "console" ? "console" : trigger.source,
      target: trigger.threadId ?? trigger.id,
      content: input.content,
      idempotencyKey: `reply:${trigger.id}`,
    });

    const result = { deliveryId: delivery.id };
    this.store.toolActions.recordOrGet({
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      runId: input.runId,
      tool: "reply",
      result,
    });
    return result;
  }

  private createTaskRecord(input: {
    ownerId: string;
    objective: string;
    definition: AgentDefinitionSpec;
    originTriggerId: string;
    parentTaskId?: string | null;
    repoId?: string | null;
    branch?: string | null;
  }): Task {
    // Pre-allocate workspace path using a temporary id pattern — TaskRepo generates id.
    const task = this.store.tasks.insert({
      ownerId: input.ownerId,
      objective: input.objective,
      definition: input.definition,
      originTriggerId: input.originTriggerId,
      workspacePath: "pending",
      branch: input.branch ?? null,
      status: "pending",
      parentTaskId: input.parentTaskId ?? null,
      repoId: input.repoId ?? null,
    });

    let workspacePath: string;
    let branch: string | null = input.branch ?? null;
    if (input.repoId) {
      const repo = this.store.repositories.get(input.repoId);
      if (!repo) throw new Error(`Unknown repository: ${input.repoId}`);
      const cachePath = this.workspaces.syncRepoCache(
        repo,
        this.opts?.getRepoAuth?.(repo.id),
      );
      const wt = this.workspaces.createWorktree({
        taskId: task.id,
        repoCachePath: cachePath,
        branch: branch ?? `osa/${task.id}`,
        baseRef: repo.defaultBranch,
      });
      workspacePath = wt.workspacePath;
      branch = wt.branch;
      const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: workspacePath, encoding: "utf8",
      }).trim();
      this.store.db.prepare("UPDATE tasks SET metadata=? WHERE id=?")
        .run(JSON.stringify({ ...task.metadata, baseCommit }), task.id);
    } else {
      workspacePath = this.workspaces.ensureTaskWorkspace(task.id);
    }

    mkdirSync(this.paths.taskSkills(task.id), { recursive: true });
    snapshotSkillsForTask(
      this.store,
      input.definition.skills,
      this.paths.taskSkills(task.id),
    );

    this.store.db
      .prepare(
        "UPDATE tasks SET workspace_path = ?, branch = ?, updated_at = ? WHERE id = ?",
      )
      .run(workspacePath, branch, nowIso(), task.id);

    // Ensure Pizza session row for the task
    const eventsPath = this.paths.sessionEvents(task.id, "main");
    mkdirSync(dirname(eventsPath), { recursive: true });
    this.store.sessions.ensure(task.id, eventsPath);

    return this.store.tasks.get(task.id)!;
  }

  private findTaskForTrigger(triggerId: string): Task | null {
    const row = this.store.db
      .prepare(
        `SELECT t.id FROM tasks t
         JOIN inbox i ON i.target = t.id
         WHERE i.trigger_id = ?
         LIMIT 1`,
      )
      .get(triggerId) as { id: string } | undefined;
    return row ? this.store.tasks.get(row.id) : null;
  }
}
