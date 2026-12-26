import type { AgentDefinitionSpec } from "../types.js";
import type { BuiltinCommand } from "@tomsun28/pizza";

// Only built-in routing profiles changed names. Provider model IDs and
// user-defined profile names are opaque.
export function agentProfile(name: string): string {
  switch (name) {
    case "worker": return "agent";
    case "worker-fast": return "agent-fast";
    case "worker-strong": return "agent-strong";
    default: return name;
  }
}

export function normalizeAgentDefinition(spec: AgentDefinitionSpec): AgentDefinitionSpec {
  const model = agentProfile(spec.model);
  return model === spec.model ? spec : { ...spec, model };
}

export function readAgentDefinition(json: string): AgentDefinitionSpec {
  return normalizeAgentDefinition(JSON.parse(json) as AgentDefinitionSpec);
}

const agentCommands = [
  "_read", "_write", "_edit", "_skill",
] as const satisfies readonly BuiltinCommand[];

export const NATIVE_AGENT_COMMANDS: ReadonlySet<string> = new Set(agentCommands);

/** Validate command permissions without rewriting definitions or snapshots. */
export function validateAgentTools(
  spec: AgentDefinitionSpec,
): asserts spec is AgentDefinitionSpec & { tools: (typeof agentCommands)[number][] } {
  if (!Array.isArray(spec.tools) || !spec.tools.every((name) => typeof name === "string"))
    throw new Error(`Agent ${spec.id}: tools must be an array of allowed CLI commands`);
  const unsupported = spec.tools.filter((name) =>
    !NATIVE_AGENT_COMMANDS.has(name) && !["_submit_result", "submit_result"].includes(name),
  );
  if (unsupported.length)
    throw new Error(
      `Agent ${spec.id}: obsolete or unsupported tools ${unsupported.join(", ")}. CLI is enabled automatically; tools must list _read/_write/_edit/_skill permissions. Update the definition and create a new Task. Background start/stop have no CLI equivalent and are not migrated automatically.`,
    );
  if (spec.tools.includes("_submit_result") || spec.tools.includes("submit_result"))
    throw new Error(`Agent ${spec.id}: remove submit_result from tools; _submit_result is registered automatically`);
  if (new Set(spec.tools).size !== spec.tools.length)
    throw new Error(`Agent ${spec.id}: duplicate CLI commands`);
  if (spec.cli !== undefined && (
    !spec.cli ||
    typeof spec.cli.allowShell !== "boolean" ||
    Object.keys(spec.cli).some((key) => key !== "allowShell")
  )) throw new Error(`Agent ${spec.id}: cli only accepts allowShell; declare underscore commands in tools`);
}
