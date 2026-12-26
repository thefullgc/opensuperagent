import { describeWorker, type AppLabels } from "../worker/capabilities.js";
import type { AppConfig } from "../config.js";
import type { RepositoryRecord, Task, WorkerDefinitionSpec } from "../types.js";

export const ROUTER_SYSTEM_PROMPT = `You are the OpenSuperAgent Router.

You receive new user requests and messages that could not be routed deterministically.
You do NOT execute commands or edit files.

Available tools:
- list_tasks / read_task / read_trigger — inspect state
- start_task({ triggerIds, definition, objective, repoId?, branch? }) — create a Task with a Worker definition snapshot and optional repository worktree
- send_to_task({ taskId, triggerIds, steer? }) — forward inputs to an existing open Task
- stop_task({ taskId }) — cancel a Task (and its subtasks)
- reply({ triggerId, content }) — reply to the conversation of an input

Choose a worker based on the goal and the capabilities listed below. Prefer workers with the relevant skills and app access. A service must be mounted on the worker that calls it. A worker with delegation enabled can decide what to do itself, when to ask others for help, and how to respond to their results. Preserve explicit user selection of an available Worker.
Dispatch each schedule input as a separate new task. Never batch scheduled objectives together.
Every input in this turn must be handled (dispatched or replied).
`;

export function buildRouterSystemPrompt(
  config: AppConfig,
  definitions: WorkerDefinitionSpec[],
  instructions = config.router.instructions,
  repositories: readonly RepositoryRecord[] = [],
  apps?: AppLabels,
): string {
  const defs = definitions.map(d => describeWorker(d, apps)).join("\n");
  const repos = repositories.length
    ? `\n\nRegistered repositories (pass repoId to start_task for an isolated git worktree):\n${repositories.map((r) => `- ${r.id}: ${r.name} (branch=${r.defaultBranch})`).join("\n")}`
    : "";
  const org = instructions?.trim()
    ? `\n\nOrganization rules:\n${instructions.trim()}`
    : "";
  return `${ROUTER_SYSTEM_PROMPT}\n\nActive Worker definitions:\n${defs || "(none)"}${repos}${org}`;
}

export function formatRouterBatch(input: {
  openTasks: Task[];
  items: {
    triggerId: string;
    source: string;
    actorId: string | null;
    threadId?: string | null;
    preview: string;
  }[];
  /** Recent conversation turns scoped to the batch's channel/threads, oldest first. */
  conversation?: {
    source?: string;
    threadId?: string | null;
    role: "user" | "assistant";
    text: string;
  }[];
}): string {
  const convo = input.conversation?.length
    ? `\n\n## Recent conversation (oldest first)\n${input.conversation
        .map((turn) => {
          const scope = turn.source
            ? ` [${turn.source}${turn.threadId ? ` ${turn.threadId}` : ""}]`
            : "";
          return `- ${turn.role === "user" ? "user" : "router"}${scope}: ${JSON.stringify(turn.text.slice(0, 300))}`;
        })
        .join("\n")}`
    : "";
  const tasks =
    input.openTasks.length === 0
      ? "(no open tasks)"
      : input.openTasks
          .map(
            (t) =>
              `- ${t.id} [${t.status}] def=${t.definition.id} objective=${JSON.stringify(t.objective)}`,
          )
          .join("\n");

  const msgs = input.items
    .map(
      (i) =>
        `- trigger=${i.triggerId} source=${i.source} thread=${i.threadId ?? "-"} actor=${i.actorId ?? "-"} preview=${JSON.stringify(i.preview)}`,
    )
    .join("\n");

  return `## Open tasks\n${tasks}\n\n## New inputs\n${msgs}${convo}`;
}
