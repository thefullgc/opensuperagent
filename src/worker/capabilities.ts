import type { WorkerDefinitionSpec } from "../types.js";
import type { Store } from "../storage/index.js";

export type AppLabels = ReadonlyMap<string, string>;

/** Only the intersection is usable. Adding access never expands an existing task. */
export function currentAppGrants(
  store: Store,
  snapshot: WorkerDefinitionSpec,
): string[] {
  const current = store.catalog
    .listActiveDefinitions()
    .find((d) => d.id === snapshot.id);
  return (snapshot.mcpServers ?? []).filter((id) =>
    current?.mcpServers?.includes(id),
  );
}

export function describeWorker(
  worker: WorkerDefinitionSpec,
  apps?: AppLabels,
): string {
  const services =
    worker.mcpServers?.flatMap((id) => (apps ? (apps.get(id) ?? []) : id)) ??
    [];
  return [
    "- " + worker.id + ": " + worker.description,
    worker.canSpawnSubtasks && "[can delegate]",
    worker.skills.length &&
      worker.tools.includes("_skill") &&
      "[skills: " + worker.skills.join(", ") + "]",
    services.length && "[MCP: " + services.join("; ") + "]",
  ]
    .filter(Boolean)
    .join(" ");
}
