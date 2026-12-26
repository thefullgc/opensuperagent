import type { EventBus } from "../events/bus.js";
import type { Store } from "../storage/index.js";
import type { Task } from "../types.js";

/**
 * Coordinates multi-worker collaboration and subtask DAG execution:
 * 1. Propagates failure when a required ('completed') upstream dependency fails/cancels.
 * 2. Unblocks downstream tasks once all their upstream dependencies are satisfied,
 *    injecting a structured summary of upstream results into the downstream inbox.
 * 3. Notifies parent tasks when child subtasks settle, waking waiting parents.
 */
export class TaskDagService {
  constructor(
    private readonly store: Store,
    private readonly events: EventBus,
    private readonly onWake?: () => void,
  ) {}

  onTaskSettled(settledTaskId: string): void {
    const settled = this.store.tasks.get(settledTaskId);
    if (!settled || !this.store.tasks.isTerminal(settled.status)) return;

    const cascaded: string[] = [];
    let shouldWake = false;

    this.store.transaction(() => {
      // 1. Evaluate every downstream dependent task.
      for (const edge of this.store.tasks.listDependents(settled.id)) {
        const downstream = this.store.tasks.get(edge.taskId);
        if (!downstream || this.store.tasks.isTerminal(downstream.status)) {
          continue;
        }

        if (edge.condition === "completed" && settled.status !== "completed") {
          const reason = `Upstream dependency ${settled.id} (${settled.definition.id}) ended with status=${settled.status}: ${settled.result?.notice ?? settled.objective}`;
          this.store.tasks.complete(
            downstream.id,
            ["pending", "active", "waiting"],
            "failed",
            {
              outcome: "failed",
              notice: reason.slice(0, 300),
              summary: reason,
            },
          );
          this.store.inbox.cancelPending(downstream.id);
          this.events.emit({
            scope: downstream.id,
            kind: "dag_failed",
            summary: reason.slice(0, 240),
            payload: { upstreamTaskId: settled.id, status: settled.status },
          });
          cascaded.push(downstream.id);
          continue;
        }

        if (!this.store.tasks.hasUnsatisfiedDependencies(downstream.id)) {
          const upstreamResults = this.store.tasks
            .listDependencies(downstream.id)
            .map((d) => this.store.tasks.get(d.dependsOnTaskId))
            .filter((t): t is Task => t !== null)
            .map((t) => formatUpstreamSummary(t))
            .join("\n\n");

          const externalId = `dag-unblocked:${downstream.id}:${settled.id}`;
          const trigger =
            this.store.triggers.findByExternal("system", externalId) ??
            this.store.triggers.insert({
              source: "system",
              externalId,
              threadId: null,
              actorId: "system",
              payloadRef: `dag:${downstream.id}`,
              preview: `All upstream DAG dependencies are now satisfied. Upstream results:\n${upstreamResults}`,
              status: "routed",
            });
          this.store.inbox.insertOrGet({
            target: downstream.id,
            triggerId: trigger.id,
          });
          if (downstream.status === "waiting") {
            this.store.tasks.transition(downstream.id, "waiting", "pending");
          }
          this.events.emit({
            scope: downstream.id,
            kind: "dag_unblocked",
            summary: `Dependencies satisfied by ${settled.id}; task unblocked`,
            payload: { upstreamTaskId: settled.id },
          });
          shouldWake = true;
        }
      }

      // 2. Notify parent task when a child subtask reaches a terminal state.
      if (settled.parentTaskId) {
        const parent = this.store.tasks.get(settled.parentTaskId);
        if (parent && !this.store.tasks.isTerminal(parent.status)) {
          const remaining = this.store.tasks.listOpenChildren(parent.id);
          const externalId = `subtask-settled:${settled.id}:${settled.status}`;
          const trigger =
            this.store.triggers.findByExternal("system", externalId) ??
            this.store.triggers.insert({
              source: "system",
              externalId,
              threadId: null,
              actorId: "system",
              payloadRef: `subtask:${settled.id}`,
              preview:
                `Subtask ${settled.id} (${settled.definition.id}) finished with status=${settled.status}.\n` +
                `Objective: ${settled.objective}\n` +
                `Notice: ${settled.result?.notice ?? "(none)"}\n` +
                `Summary: ${settled.result?.summary ?? "(none)"}\n` +
                (settled.branch ? `Branch: ${settled.branch}\n` : "") +
                (settled.result?.artifacts?.length
                  ? `Artifacts: ${settled.result.artifacts.join(", ")}\n`
                  : "") +
                `Remaining open subtasks: ${remaining.length}${remaining.length ? ` (${remaining.map((c) => `${c.id}:${c.status}`).join(", ")})` : " (all subtasks settled)"}`,
              status: "routed",
            });
          this.store.inbox.insertOrGet({
            target: parent.id,
            triggerId: trigger.id,
          });
          if (parent.status === "waiting") {
            this.store.tasks.transition(parent.id, "waiting", "pending");
          }
          this.events.emit({
            scope: parent.id,
            kind: "subtask_settled",
            summary: `Subtask ${settled.id} (${settled.definition.id}) ${settled.status}; ${remaining.length} open remaining`,
            payload: {
              childTaskId: settled.id,
              status: settled.status,
              remainingOpen: remaining.length,
            },
          });
          shouldWake = true;
        }
      }
    });

    for (const failedId of cascaded) {
      this.onTaskSettled(failedId);
    }
    if (shouldWake) {
      this.onWake?.();
    }
  }
}

function formatUpstreamSummary(task: Task): string {
  const lines = [
    `- Upstream Task ${task.id} [${task.status}] worker=${task.definition.id}`,
    `  Objective: ${task.objective}`,
  ];
  if (task.branch) lines.push(`  Branch: ${task.branch}`);
  if (task.result) {
    lines.push(`  Outcome: ${task.result.outcome}`);
    lines.push(`  Notice: ${task.result.notice}`);
    lines.push(`  Summary: ${task.result.summary}`);
    if (task.result.artifacts?.length) {
      lines.push(`  Artifacts: ${task.result.artifacts.join(", ")}`);
    }
  }
  return lines.join("\n");
}
