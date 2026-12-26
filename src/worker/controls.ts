import type { Store } from "../storage/index.js";
import type { DeliveryService } from "../delivery/index.js";
import type { SubmitOutcome, TaskResult } from "../types.js";

/** Application task controls. Generic tools execute in Pizza. */
export class WorkerControls {
  constructor(
    private readonly store: Store,
    private readonly delivery: DeliveryService,
    private readonly onTaskSettled?: (taskId: string) => void,
  ) {}

  definition(taskId: string) {
    const task = this.store.tasks.get(taskId);
    if (!task) throw new Error("Task not found");
    if (this.store.tasks.isTerminal(task.status)) throw new Error("Task is closed");
    return task.definition;
  }

  submitResult(input: {
    sessionId: string;
    toolCallId: string;
    runId: string;
    taskId: string;
    outcome: SubmitOutcome;
    notice: string;
    summary: string;
    artifacts?: string[];
  }): { ok: true; deliveryId?: string } | { ok: false; reason: string } {
    const existing = this.store.toolActions.get(
      input.sessionId,
      input.toolCallId,
    );
    if (existing) {
      return existing.result as
        | { ok: true; deliveryId?: string }
        | { ok: false; reason: string };
    }

    const task = this.store.tasks.get(input.taskId);
    if (!task || this.store.tasks.isTerminal(task.status)) {
      const result = { ok: false as const, reason: "task not open" };
      this.store.toolActions.recordOrGet({
        sessionId: input.sessionId,
        toolCallId: input.toolCallId,
        runId: input.runId,
        tool: "submit_result",
        result,
      });
      return result;
    }

    if (input.outcome === "completed") {
      const busy = this.store.operations.findActiveForTask(input.taskId);
      if (busy) {
        const result = {
          ok: false as const,
          reason: `command still running: ${busy.id}`,
        };
        this.store.toolActions.recordOrGet({
          sessionId: input.sessionId,
          toolCallId: input.toolCallId,
          runId: input.runId,
          tool: "submit_result",
          result,
        });
        return result;
      }
      const pending = this.store.inbox.listPending(input.taskId);
      if (pending.length > 0) {
        const result = {
          ok: false as const,
          reason: `pending inbox items: ${pending.length}`,
        };
        this.store.toolActions.recordOrGet({
          sessionId: input.sessionId,
          toolCallId: input.toolCallId,
          runId: input.runId,
          tool: "submit_result",
          result,
        });
        return result;
      }
      const openChildren = this.store.tasks.listOpenChildren(input.taskId);
      if (openChildren.length > 0) {
        const result = {
          ok: false as const,
          reason: `open subtasks still running: ${openChildren.map((c) => `${c.id}(${c.status})`).join(", ")}`,
        };
        this.store.toolActions.recordOrGet({
          sessionId: input.sessionId,
          toolCallId: input.toolCallId,
          runId: input.runId,
          tool: "submit_result",
          result,
        });
        return result;
      }
    }

    const taskResult: TaskResult = {
      outcome: input.outcome,
      notice: input.notice,
      summary: input.summary,
      artifacts: input.artifacts,
    };

    const status =
      input.outcome === "needs_input"
        ? "waiting"
        : input.outcome === "failed"
          ? "failed"
          : "completed";

    const delivery = this.store.transaction(() => {
      this.store.tasks.complete(
        task.id,
        ["pending", "active", "waiting"],
        status === "waiting" ? "waiting" : status,
        taskResult,
      );

      // Subtasks report back to their parent Task instead
      // of posting raw intermediate results directly to the external chat channel.
      if (task.parentTaskId) {
        // A request for clarification is not terminal, but the lead still
        // needs an actionable message or both workers can wait forever.
        const parent = this.store.tasks.get(task.parentTaskId);
        if (status === "waiting" && parent && !this.store.tasks.isTerminal(parent.status)) {
          const question = this.store.triggers.insert({
            source: "system", externalId: `question:${task.id}:${input.runId}:${input.toolCallId}`,
            actorId: task.id, payloadRef: `subtask:${task.id}`, status: "routed",
            preview: `Subtask ${task.id} needs input: ${input.notice}\n${input.summary}\nUse _subtask reply --id ${task.id} --text TEXT to answer. Ask the user if needed.`,
          });
          this.store.inbox.insertOrGet({ target: parent.id, triggerId: question.id });
          if (parent.status === "waiting") this.store.tasks.transition(parent.id, "waiting", "pending");
        }
        return null;
      }

      const origin = this.store.triggers.get(task.originTriggerId);
      const channel =
        origin?.source === "console"
          ? "console"
          : (origin?.source ?? "console");
      const target = origin?.threadId ?? task.originTriggerId;
      return this.delivery.enqueue({
        channel,
        target,
        content: input.notice,
        idempotencyKey: `submit:${input.sessionId}:${input.toolCallId}`,
      });
    });

    const result = delivery
      ? { ok: true as const, deliveryId: delivery.id }
      : { ok: true as const };
    this.store.toolActions.recordOrGet({
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      runId: input.runId,
      tool: "submit_result",
      result,
    });
    if (status === "completed" || status === "failed") {
      this.onTaskSettled?.(task.id);
    }
    return result;
  }
}
