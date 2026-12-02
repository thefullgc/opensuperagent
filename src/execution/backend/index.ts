import { inProcessBackendFactory } from "./inprocess.js";
import { BackendRegistry } from "./registry.js";

/** Built-in backends for this migration step. bwrap registers in a later step. */
export function createBackendRegistry(): BackendRegistry {
  const registry = new BackendRegistry();
  registry.register(inProcessBackendFactory);
  return registry;
}

export { InProcessBackend, inProcessBackendFactory } from "./inprocess.js";
export { BackendRegistry } from "./registry.js";
export {
  executionBackendId,
  logBackendReport,
  selectExecutionBackend,
} from "./select.js";
export { BackendSelectionError, SandboxStartError } from "./types.js";
export type {
  BackendFactory,
  BackendReport,
  ExecutionBackend,
  ShellExecRequest,
  ShellExecResult,
  ShellExecutor,
  ShellSource,
} from "./types.js";
