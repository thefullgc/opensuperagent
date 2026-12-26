import { parseArgs } from "node:util";
import type { CliCommandDefinition } from "@tomsun28/pizza/sdk";
import type { Store } from "../storage/index.js";
import type { RouterTools } from "../router/tools.js";
import { enforcePolicy, type RuntimeHooks } from "../runtime/hooks.js";

type ParsedSubtaskArgs =
  | {
      action: "spawn";
      definition: string;
      objective: string;
      repoId?: string;
      branch?: string;
    }
  | { action: "reply"; id: string; text: string }
  | { action: "list" }
  | { action: "read"; id: string }
  | { action: "cancel"; id: string };

function parseSubtaskArgs(args: string[], heredoc?: string): ParsedSubtaskArgs {
  const [sub, ...rest] = args;
  if (sub === "list") {
    return { action: "list" };
  }
  if (sub === "reply") {
    const { values } = parseArgs({
      args: rest, options: { id: { type: "string" }, text: { type: "string" } },
    });
    if (!values.id || !values.text?.trim()) throw new Error("_subtask reply requires --id TASK_ID --text TEXT");
    return { action: "reply", id: values.id, text: values.text.trim() };
  }
  if (sub === "read" || sub === "cancel") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: { id: { type: "string" } },
    });
    if (!values.id) {
      throw new Error(`_subtask ${sub} requires --id TASK_ID`);
    }
    return { action: sub, id: values.id };
  }
  if (sub === "spawn") {
    if (heredoc !== undefined) {
      const parsed = JSON.parse(heredoc) as Record<string, unknown>;
      return validateSpawnObject(parsed);
    }
    const { values } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        json: { type: "string" },
        definition: { type: "string" },
        objective: { type: "string" },
        repo: { type: "string" },
        branch: { type: "string" },
      },
    });
    if (values.json !== undefined) {
      return validateSpawnObject(
        JSON.parse(values.json) as Record<string, unknown>,
      );
    }
    return validateSpawnObject({
      definition: values.definition,
      objective: values.objective,
      repoId: values.repo,
      branch: values.branch,
    });
  }
  throw new Error(
    "_subtask requires subcommand 'spawn', 'list', 'read', 'reply', or 'cancel'. Run `_subtask --help`.",
  );
}

function validateSpawnObject(
  obj: Record<string, unknown>,
): Extract<ParsedSubtaskArgs, { action: "spawn" }> {
  for (const key of Object.keys(obj)) {
    if (!["definition", "objective", "repoId", "branch"].includes(key))
      throw new Error(`Unsupported spawn argument: ${key}. Spawn a task only when ready to run it.`);
  }
  const definition = typeof obj.definition === "string" ? obj.definition.trim() : "";
  const objective = typeof obj.objective === "string" ? obj.objective.trim() : "";
  if (!definition || !objective) {
    throw new Error("_subtask spawn requires --definition ID and --objective TEXT");
  }
  return {
    action: "spawn",
    definition,
    objective,
    repoId: typeof obj.repoId === "string" && obj.repoId.trim() ? obj.repoId.trim() : undefined,
    branch: typeof obj.branch === "string" && obj.branch.trim() ? obj.branch.trim() : undefined,
  };
}

/**
 * Native Pizza CLI command `_subtask` allowing a coordinating Worker to spawn
 * specialized child Workers, inspect results, or cancel
 * subtasks. Child results route back to this parent automatically on completion.
 */
export function subtaskCommand(input: {
  store: Store;
  routerTools: RouterTools;
  taskId: string;
  actorId?: string | null;
  sessionId: string;
  runId: () => string;
  hooks?: RuntimeHooks;
  onWake?: () => void;
}): CliCommandDefinition<ParsedSubtaskArgs> {
  return {
    name: "_subtask",
    description:
      "Delegate work now, inspect results, answer questions or stop a subtask.",
    help: [
      "_subtask spawn --definition WORKER_ID --objective TEXT [--repo REPO_ID] [--branch BRANCH]",
      "_subtask spawn --json '{\"definition\":\"review\",\"objective\":\"...\"}'",
      "_subtask list",
      "_subtask read --id TASK_ID",
      "_subtask reply --id TASK_ID --text TEXT",
      "_subtask cancel --id TASK_ID",
      "After spawning subtasks, you may end your turn without calling _submit_result; the system will pause this Task in waiting state and wake you automatically when subtasks finish.",
    ].join("\n"),
    parseArguments: parseSubtaskArgs,
    async execute(toolCallId, params, signal) {
      signal?.throwIfAborted();
      const parent = input.store.tasks.get(input.taskId);
      if (!parent || input.store.tasks.isTerminal(parent.status)) throw new Error(`Parent task not found: ${input.taskId}`);

      if (params.action === "list") {
        const children = input.store.tasks.listChildren(input.taskId).map((c) => ({
          id: c.id,
          definition: c.definition.id,
          objective: c.objective,
          status: c.status,
          branch: c.branch,
          repoId: c.repoId ?? null,
          outcome: c.result?.outcome ?? null,
          notice: c.result?.notice ?? null,
        }));
        return {
          details: { result: children },
          content: [{ type: "text", text: JSON.stringify(children, null, 2) }],
        };
      }

      if (params.action === "read") {
        const allowed = input.store.tasks.get(params.id);
        if (!allowed || allowed.parentTaskId !== parent.id)
          throw new Error(`Task ${params.id} is not a direct subtask of ${parent.id}`);
        const detail = {
          id: allowed.id,
          parentTaskId: allowed.parentTaskId ?? null,
          definition: allowed.definition.id,
          objective: allowed.objective,
          status: allowed.status,
          branch: allowed.branch,
          repoId: allowed.repoId ?? null,
          workspacePath: allowed.workspacePath,
          result: allowed.result,
        };
        return {
          details: { result: detail },
          content: [{ type: "text", text: JSON.stringify(detail, null, 2) }],
        };
      }

      if (params.action === "reply") {
        await enforcePolicy(input.hooks, {
          kind: "subtask", action: "reply", taskId: parent.id,
          actorId: input.actorId, target: params.id,
        });
        input.store.transaction(() => {
          const externalId = `subtask-reply:${input.sessionId}:${toolCallId}`;
          if (input.store.triggers.findByExternal("system", externalId)) return;
          const child = input.store.tasks.get(params.id);
          if (!child || child.parentTaskId !== parent.id || child.status !== "waiting" ||
              child.result?.outcome !== "needs_input")
            throw new Error("Only a direct subtask awaiting input can receive a reply");
          const answer = input.store.triggers.insert({
            source: "system", externalId, actorId: parent.id, status: "routed",
            payloadRef: `parent:${parent.id}`, preview: params.text,
          });
          input.store.inbox.insertOrGet({ target: child.id, triggerId: answer.id });
          input.store.tasks.transition(child.id, "waiting", "pending");
        });
        input.onWake?.();
        return { details: { result: { ok: true } }, content: [{ type: "text", text: "Reply queued" }] };
      }

      if (params.action === "cancel") {
        const descendants = new Set(
          input.store.tasks.listDescendantIds(input.taskId),
        );
        if (!descendants.has(params.id)) {
          throw new Error(`Task ${params.id} is not a subtask of ${input.taskId}`);
        }
        await enforcePolicy(input.hooks, {
          kind: "subtask",
          action: "cancel",
          taskId: input.taskId,
          actorId: input.actorId,
          target: params.id,
        });
        const res = input.routerTools.stopTask({
          sessionId: input.sessionId,
          toolCallId,
          runId: input.runId(),
          taskId: params.id,
        });
        return {
          details: { result: res },
          content: [{ type: "text", text: JSON.stringify(res) }],
        };
      }

      // action === "spawn"
      const existing = input.store.toolActions.get(input.sessionId, toolCallId);
      if (existing) {
        return {
          details: { result: existing.result },
          content: [{ type: "text", text: JSON.stringify(existing.result) }],
        };
      }

      await enforcePolicy(input.hooks, {
        kind: "subtask",
        action: "spawn",
        taskId: input.taskId,
        actorId: input.actorId,
        target: params.definition,
        args: { objective: params.objective },
      });

      const triggerExternalId = `subtask-spawn:${input.sessionId}:${toolCallId}`;
      const trigger =
        input.store.triggers.findByExternal("system", triggerExternalId) ??
        input.store.triggers.insert({
          source: "system",
          externalId: triggerExternalId,
          threadId: null,
          actorId: input.taskId,
          payloadRef: `parent:${input.taskId}`,
          preview: params.objective,
          status: "routed",
        });

      const created = input.routerTools.startTask({
        sessionId: input.sessionId,
        toolCallId,
        runId: input.runId(),
        triggerIds: [trigger.id],
        definition: params.definition,
        objective: params.objective,
        ownerId: parent.ownerId,
        parentTaskId: input.taskId,
        repoId: params.repoId ?? parent.repoId ?? undefined,
        branch: params.branch,
        inheritObserverThreadsFromTaskId: input.taskId,
      });
      input.onWake?.();
      return {
        details: { result: created },
        content: [{ type: "text", text: JSON.stringify(created) }],
      };
    },
  };
}
