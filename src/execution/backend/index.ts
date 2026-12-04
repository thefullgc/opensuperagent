import { bwrapBackendFactory } from "./bwrap/backend.js";
import { inProcessBackendFactory } from "./inprocess.js";
import { BackendRegistry } from "./registry.js";

/** Built-in backends. Default selection stays inprocess until config says otherwise. */
export function createBackendRegistry(): BackendRegistry {
  const registry = new BackendRegistry();
  registry.register(inProcessBackendFactory);
  registry.register(bwrapBackendFactory);
  return registry;
}

export { BwrapBackend, bwrapBackendFactory } from "./bwrap/backend.js";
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
