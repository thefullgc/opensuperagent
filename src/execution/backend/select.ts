import type { AppConfig } from "../../config.js";
import type { BackendRegistry } from "./registry.js";
import type { BackendReport, ExecutionBackend } from "./types.js";

/** File value, then env. An empty env var is unset and does not clear the file. */
export function executionBackendId(config: AppConfig): string {
  const fromEnv = process.env.OPENSUPERAGENT_EXECUTION_BACKEND;
  return fromEnv && fromEnv.length > 0
    ? fromEnv
    : (config.execution.backend ?? "inprocess");
}

/** One startup line: id, availability, version, and whether cgroup is on. */
export function logBackendReport(report: BackendReport): void {
  const details = { ...(report.details ?? {}) };
  const version = details.version ?? "n/a";
  const cgroup = details.cgroup ?? "off";
  delete details.version;
  delete details.cgroup;
  console.log(
    `[backend] ${JSON.stringify({
      id: report.id,
      available: report.available,
      version,
      cgroup,
      ...details,
      reasons: report.reasons,
    })}`,
  );
}

export async function selectExecutionBackend(
  registry: BackendRegistry,
  config: AppConfig,
): Promise<ExecutionBackend> {
  const backend = registry.create(executionBackendId(config), config);
  const report = await backend.preflight({ required: true });
  logBackendReport(report);
  return backend;
}
