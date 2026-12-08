import type { AppConfig } from "../config.js";
import { buildRouterSystemPrompt } from "../router/prompts.js";
import type { Store } from "../storage/index.js";
import type { ModelSelection, WorkerDefinitionSpec } from "../types.js";
import { buildWorkerPrompt } from "../worker/loop.js";
import { readProjectContext } from "../worker/project-context.js";
import { buildWatchdogSystemPrompt } from "../watchdog/index.js";
import type { AgentParameters, AgentStore } from "./store.js";

const DEFAULT_WORKER_TOOLS = ["_read", "_write", "_edit", "_skill"];

export interface RunSpec {
  systemPrompt: string;
  /** Null keeps the role's provider routing profile. */
  selection: ModelSelection | null;
  /** When set, the role's chat tools are limited to this subset. */
  toolNames?: string[];
}

/**
 * Turns pinned agent versions into the prompts, models and worker snapshots
 * the Router, Watchdog and Worker loops already consume.
 * A missing worker pin leaves the catalog definition unchanged.
 */
export class AgentRuntime {
  constructor(
    readonly agents: AgentStore,
    private readonly store: Store,
    private readonly config: AppConfig,
  ) {}

  pinToken(role: "router" | "watchdog"): string {
    const pin = this.agents.pinned(role);
    return pin ? `${pin.agentId}@${pin.version}` : "";
  }

  routerInstructions(): string {
    return (
      this.agents.pinned("router")?.parameters.instructions ??
      this.config.router.instructions
    );
  }

  routerPrompt(): string {
    return buildRouterSystemPrompt(
      this.config,
      this.definitions(),
      this.routerInstructions(),
    );
  }

  watchdogPrompt(): string {
    return buildWatchdogSystemPrompt(
      this.agents.pinned("watchdog")?.parameters.instructions ?? "",
    );
  }

  definitions(): WorkerDefinitionSpec[] {
    const catalog = this.store.catalog.listActiveDefinitions();
    const slots = this.agents.bindings.workers;
    const overlaid = catalog.map((definition) =>
      slots[definition.id] ? this.materialize(definition.id, definition)! : definition,
    );
    const extra = Object.keys(slots)
      .filter((id) => !catalog.some((definition) => definition.id === id))
      .map((id) => this.materialize(id, null)!);
    return [...overlaid, ...extra];
  }

  definition(id: string): WorkerDefinitionSpec | null {
    const catalog = this.store.catalog.getDefinition(id);
    if (!this.agents.bindings.workers[id]) return catalog;
    return this.materialize(id, catalog);
  }

  /** Spec for the next run of this session. Workers read the task snapshot. */
  resolveRun(session: { owner: string }): RunSpec {
    if (session.owner === "router") return this.roleSpec("router", this.routerPrompt());
    if (session.owner === "watchdog")
      return this.roleSpec("watchdog", this.watchdogPrompt());
    const task = this.store.tasks.get(session.owner);
    if (!task) throw new Error(`Worker session ${session.owner} has no task`);
    return {
      systemPrompt: buildWorkerPrompt(
        task.definition.systemPrompt,
        task.definition.skills,
        readProjectContext(task.workspacePath),
      ),
      selection: task.definition.modelSelection ?? null,
    };
  }

  private roleSpec(role: "router" | "watchdog", systemPrompt: string): RunSpec {
    const pin = this.agents.pinned(role);
    return {
      systemPrompt,
      selection: selectionOf(pin?.parameters),
      toolNames: pin?.parameters.tools.length ? pin.parameters.tools : undefined,
    };
  }

  private materialize(
    slotId: string,
    catalog: WorkerDefinitionSpec | null,
  ): WorkerDefinitionSpec | null {
    const pin = this.agents.workerPin(slotId);
    if (!pin) return catalog;
    const parameters = pin.parameters;
    const selection = selectionOf(parameters);
    const tools = parameters.tools.length
      ? parameters.tools
      : (catalog?.tools ?? DEFAULT_WORKER_TOOLS);
    return {
      id: slotId,
      description: parameters.description.trim() || catalog?.description || pin.name,
      systemPrompt:
        parameters.instructions.trim() ||
        catalog?.systemPrompt ||
        `You are ${pin.name}. Complete the task and submit a result.`,
      model: selection?.model ?? catalog?.model ?? "worker",
      tools: [...tools],
      skills: parameters.skills.length ? [...parameters.skills] : [...(catalog?.skills ?? [])],
      cli: {
        allowShell: parameters.allowShell ?? catalog?.cli?.allowShell ?? false,
      },
      agentRef: { agentId: pin.agentId, version: pin.version },
      ...(selection ? { modelSelection: selection } : {}),
    };
  }
}

function selectionOf(parameters: AgentParameters | undefined): ModelSelection | null {
  if (!parameters?.providerId || !parameters.model) return null;
  return { providerId: parameters.providerId, model: parameters.model };
}
