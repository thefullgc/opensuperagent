import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ROUTER_CHAT_TOOLS, WATCHDOG_CHAT_TOOLS } from "../llm/tools-router.js";
import { NATIVE_WORKER_COMMANDS } from "../worker/definition.js";

const idPattern = /^[a-zA-Z0-9_-]{1,60}$/;
const agentId = z.string().regex(idPattern);

export const AgentRoleSchema = z.enum(["router", "worker", "watchdog"]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentParametersSchema = z.object({
  instructions: z.string().max(100_000).default(""),
  description: z.string().max(2_000).default(""),
  providerId: agentId.nullable().default(null),
  model: z.string().trim().min(1).max(200).nullable().default(null),
  tools: z.array(z.string().trim().min(1).max(80)).max(40).default([]),
  allowShell: z.boolean().nullable().default(null),
  skills: z.array(z.string().trim().min(1).max(80)).max(40).default([]),
});
export type AgentParameters = z.infer<typeof AgentParametersSchema>;

const VersionSchema = z.object({
  version: z.number().int().positive(),
  createdAt: z.string(),
  parameters: AgentParametersSchema,
});
export type AgentVersion = z.infer<typeof VersionSchema>;

const AgentSchema = z.object({
  id: agentId,
  name: z.string().trim().min(1).max(100),
  role: AgentRoleSchema,
  createdAt: z.string(),
  versions: z.array(VersionSchema).min(1),
});
export type AgentRecord = z.infer<typeof AgentSchema>;

export const AgentBindingSchema = z.object({
  agentId,
  version: z.number().int().positive(),
});
export type AgentBinding = z.infer<typeof AgentBindingSchema>;

const BindingsSchema = z.object({
  router: AgentBindingSchema.nullable().default(null),
  watchdog: AgentBindingSchema.nullable().default(null),
  workers: z.record(agentId, AgentBindingSchema).default({}),
});
export type AgentBindings = z.infer<typeof BindingsSchema>;

const FileSchema = z.object({
  version: z.literal(1).default(1),
  revision: z.number().int().default(0),
  agents: z.array(AgentSchema).default([]),
  bindings: BindingsSchema.default({
    router: null,
    watchdog: null,
    workers: {},
  }),
});
type AgentFile = z.infer<typeof FileSchema>;

const toolNames = {
  router: new Set(ROUTER_CHAT_TOOLS.map((tool) => tool.function.name)),
  watchdog: new Set(WATCHDOG_CHAT_TOOLS.map((tool) => tool.function.name)),
  worker: NATIVE_WORKER_COMMANDS,
} as const;

export class AgentError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export type ProviderLookup = (id: string) => { models: string[] } | null;

export interface PinnedAgent {
  agentId: string;
  name: string;
  role: AgentRole;
  version: number;
  parameters: AgentParameters;
}

/**
 * Custom agents and their immutable versions live in data_root/agents.json.
 * A version is append-only. The runtime pin (bindings) chooses which version
 * a role runs; saving a new version does not move that pin.
 * Provider ids are references into the settings store. API keys are not stored here.
 */
export class AgentStore {
  private state: AgentFile;
  readonly file: string;

  constructor(
    dataRoot: string,
    private readonly options: {
      routerInstructions?: string;
      lookupProvider?: ProviderLookup;
    } = {},
  ) {
    this.file = join(dataRoot, "agents.json");
    const existed = existsSync(this.file);
    this.state = existed
      ? FileSchema.parse(JSON.parse(readFileSync(this.file, "utf8")))
      : FileSchema.parse({});
    if (!existed) this.commit(this.seed(options.routerInstructions ?? ""));
    else chmodSync(this.file, 0o600);
  }

  get bindings(): AgentBindings {
    return structuredClone(this.state.bindings);
  }

  get revision(): number {
    return this.state.revision;
  }

  snapshot() {
    return {
      revision: this.state.revision,
      agents: structuredClone(this.state.agents),
      bindings: this.bindings,
    };
  }

  get(id: string): AgentRecord {
    return structuredClone(this.must(id));
  }

  version(agentId: string, version: number): AgentVersion {
    const found = this.must(agentId).versions.find((item) => item.version === version);
    if (!found) throw new AgentError(`Agent ${agentId} has no version ${version}`, 404);
    return structuredClone(found);
  }

  /** The version the role is pinned to. Null when the role is unbound. */
  pinned(role: "router" | "watchdog"): PinnedAgent | null {
    return this.pin(this.state.bindings[role], role);
  }

  workerPin(slotId: string): PinnedAgent | null {
    return this.pin(this.state.bindings.workers[slotId], "worker");
  }

  usesProvider(providerId: string): boolean {
    return this.state.agents.some((agent) =>
      agent.versions.some((version) => version.parameters.providerId === providerId),
    );
  }

  create(input: unknown) {
    const parsed = z
      .object({
        id: agentId,
        name: z.string().trim().min(1).max(100),
        role: AgentRoleSchema,
        parameters: AgentParametersSchema.optional(),
      })
      .parse(input);
    if (this.state.agents.some((agent) => agent.id === parsed.id))
      throw new AgentError(`Agent ${parsed.id} already exists`, 409);
    const parameters = this.parametersFor(parsed.role, parsed.parameters ?? {});
    const now = new Date().toISOString();
    const next = structuredClone(this.state);
    next.agents.push({
      id: parsed.id,
      name: parsed.name,
      role: parsed.role,
      createdAt: now,
      versions: [{ version: 1, createdAt: now, parameters }],
    });
    this.commit(next);
    return this.snapshot();
  }

  addVersion(id: string, input: unknown) {
    const agent = this.must(id);
    const body = z.object({ parameters: AgentParametersSchema.optional() }).parse(input);
    const parameters = this.parametersFor(agent.role, body.parameters ?? {});
    const next = structuredClone(this.state);
    const target = next.agents.find((item) => item.id === id)!;
    const latest = target.versions[target.versions.length - 1]!.version;
    target.versions.push({
      version: latest + 1,
      createdAt: new Date().toISOString(),
      parameters,
    });
    this.commit(next);
    return this.snapshot();
  }

  rename(id: string, input: unknown) {
    this.must(id);
    const { name } = z.object({ name: z.string().trim().min(1).max(100) }).parse(input);
    const next = structuredClone(this.state);
    next.agents.find((agent) => agent.id === id)!.name = name;
    this.commit(next);
    return this.snapshot();
  }

  remove(id: string) {
    this.must(id);
    const used = [
      this.state.bindings.router,
      this.state.bindings.watchdog,
      ...Object.values(this.state.bindings.workers),
    ].some((binding) => binding?.agentId === id);
    if (used) throw new AgentError("Agent is pinned to a running role", 409);
    const next = structuredClone(this.state);
    next.agents = next.agents.filter((agent) => agent.id !== id);
    this.commit(next);
    return this.snapshot();
  }

  /**
   * Merge a bindings patch. Omitted roles stay as they are.
   * `null` clears a router or watchdog pin. A null worker slot removes that slot.
   * Versions already saved are not rewritten.
   */
  saveBindings(input: unknown) {
    const patch = z
      .object({
        router: AgentBindingSchema.nullable().optional(),
        watchdog: AgentBindingSchema.nullable().optional(),
        workers: z.record(agentId, AgentBindingSchema.nullable()).optional(),
      })
      .parse(input);
    const next = structuredClone(this.state);
    if (patch.router !== undefined) next.bindings.router = patch.router;
    if (patch.watchdog !== undefined) next.bindings.watchdog = patch.watchdog;
    if (patch.workers) {
      for (const [slot, binding] of Object.entries(patch.workers)) {
        if (binding == null) delete next.bindings.workers[slot];
        else next.bindings.workers[slot] = binding;
      }
    }
    this.assertBindings(next.bindings);
    this.commit(next);
    return this.snapshot();
  }

  private pin(binding: AgentBinding | null | undefined, role: AgentRole): PinnedAgent | null {
    if (!binding) return null;
    const agent = this.must(binding.agentId);
    if (agent.role !== role)
      throw new AgentError(`Agent ${agent.id} is a ${agent.role}, not a ${role}`);
    const version = agent.versions.find((item) => item.version === binding.version);
    if (!version)
      throw new AgentError(`Agent ${agent.id} has no version ${binding.version}`, 404);
    return {
      agentId: agent.id,
      name: agent.name,
      role: agent.role,
      version: version.version,
      parameters: structuredClone(version.parameters),
    };
  }

  private assertBindings(bindings: AgentBindings) {
    this.pin(bindings.router, "router");
    this.pin(bindings.watchdog, "watchdog");
    for (const binding of Object.values(bindings.workers)) this.pin(binding, "worker");
  }

  private parametersFor(role: AgentRole, input: unknown): AgentParameters {
    const parameters = AgentParametersSchema.parse(input);
    const allowed = toolNames[role];
    const unknown = parameters.tools.filter((name) => !allowed.has(name));
    if (unknown.length)
      throw new AgentError(
        `${role} agents cannot use ${unknown.join(", ")}`,
      );
    if (new Set(parameters.tools).size !== parameters.tools.length)
      throw new AgentError("Duplicate tools");
    if (role !== "worker" && parameters.allowShell != null)
      throw new AgentError("allowShell is only valid for worker agents");
    if (role !== "worker" && parameters.skills.length)
      throw new AgentError("skills are only valid for worker agents");
    if (parameters.providerId) {
      if (!parameters.model) throw new AgentError("Choose a model for the provider");
      const provider = this.options.lookupProvider?.(parameters.providerId) ?? null;
      if (!provider)
        throw new AgentError(`Unknown provider ${parameters.providerId}`, 404);
      if (!provider.models.includes(parameters.model))
        throw new AgentError(
          `Model ${parameters.model} is not configured on ${parameters.providerId}`,
        );
    } else if (parameters.model) {
      throw new AgentError("Choose a provider for the model");
    }
    return parameters;
  }

  private must(id: string): AgentRecord {
    const agent = this.state.agents.find((item) => item.id === id);
    if (!agent) throw new AgentError(`Agent ${id} not found`, 404);
    return agent;
  }

  private seed(routerInstructions: string): AgentFile {
    const now = new Date().toISOString();
    const blank = AgentParametersSchema.parse({});
    const agent = (
      id: string,
      name: string,
      role: AgentRole,
      instructions: string,
    ): AgentRecord => ({
      id,
      name,
      role,
      createdAt: now,
      versions: [
        {
          version: 1,
          createdAt: now,
          parameters: { ...blank, instructions },
        },
      ],
    });
    return FileSchema.parse({
      version: 1,
      revision: 0,
      agents: [
        agent("router", "Router", "router", routerInstructions),
        agent("watchdog", "Watchdog", "watchdog", ""),
      ],
      bindings: {
        router: { agentId: "router", version: 1 },
        watchdog: { agentId: "watchdog", version: 1 },
        workers: {},
      },
    });
  }

  private commit(next: AgentFile) {
    next.revision = this.state.revision + 1;
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(next, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
    chmodSync(this.file, 0o600);
    this.state = next;
  }
}
