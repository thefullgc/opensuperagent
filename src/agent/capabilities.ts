import type { AgentDefinitionSpec } from "../types.js";
import type { Store } from "../storage/index.js";

export type AppLabels = ReadonlyMap<string, string>;

/** Only the intersection is usable. Adding access never expands an existing task. */
export function currentAppGrants(
  store: Store,
  snapshot: AgentDefinitionSpec,
): string[] {
  const current = store.catalog
    .listActiveDefinitions()
    .find((d) => d.id === snapshot.id);
  return (snapshot.mcpServers ?? []).filter((id) =>
    current?.mcpServers?.includes(id),
  );
}

export function describeAgent(
  agent: AgentDefinitionSpec,
  apps?: AppLabels,
): string {
  const services =
    agent.mcpServers?.flatMap((id) => (apps ? (apps.get(id) ?? []) : id)) ??
    [];
  return [
    "- " + agent.id + ": " + agent.description,
    agent.environmentId && "[env: " + agent.environmentId + "]",
    agent.vaultIds?.length && "[vaults: " + agent.vaultIds.join(", ") + "]",
    agent.canSpawnSubtasks && "[can delegate]",
    agent.skills.length &&
      agent.tools.includes("_skill") &&
      "[skills: " + agent.skills.join(", ") + "]",
    services.length && "[MCP: " + services.join("; ") + "]",
  ]
    .filter(Boolean)
    .join(" ");
}
