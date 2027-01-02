import type { CliProbeResult, EnvironmentRecord } from "../../types.js";
import type { Store } from "../../storage/index.js";
import type { WorkQueue } from "../work-queue.js";
import { computeEnvironmentHash } from "../spec.js";
import type {
  BuildArtifactResult,
  ExecSandboxRequest,
  ExecSandboxResult,
  ProviderHealthStatus,
  ProvisionSandboxRequest,
  ProvisionSandboxResult,
  SandboxFsOperation,
  SandboxHandle,
  SandboxProvider,
  SandboxProviderCapabilities,
} from "../provider.js";

/**
 * Pull-based Remote HA Worker `SandboxProvider`.
 *
 * Dispatches sandbox lifecycle, command execution, and remote workspace FS operations
 * through `WorkQueue` to outbound-only `opensuperagent worker` nodes matched by
 * `EnvironmentSpec.workerSelector` labels.
 */
export class RemoteWorkerSandboxProvider implements SandboxProvider {
  readonly kind = "remote";
  readonly displayName = "Remote HA Worker Pool";
  readonly capabilities: SandboxProviderCapabilities = {
    supportsImageBuild: false,
    workspaceTransport: "remote-rpc",
    supportsReadOnlyMount: true,
    supportsPauseResume: true,
    supportsSnapshots: false,
    supportsWarmPool: false,
    supportsDeltaInspect: false,
    supportsReconcile: false,
    isolationLevel: "remote-cluster",
  };

  constructor(
    private readonly store: Store,
    private readonly workQueue: WorkQueue,
  ) {}

  getLiveHealth(): ProviderHealthStatus {
    const online = this.store.runtimeWorkers
      .listWorkers()
      .filter((w) => w.mode === "remote" && w.status === "online");
    return {
      available: online.length > 0,
      version: `${online.length} online worker(s)`,
      reason:
        online.length > 0
          ? undefined
          : "No remote worker nodes currently connected",
      metadata: { onlineWorkers: online.length },
    };
  }

  async checkHealth(): Promise<ProviderHealthStatus> {
    return this.getLiveHealth();
  }

  async buildArtifact(env: EnvironmentRecord): Promise<BuildArtifactResult> {
    return {
      image: env.spec.baseImage,
      specHash: computeEnvironmentHash(env.spec),
      log: "Remote worker environment ready (image built/pulled on remote worker).",
      cached: true,
    };
  }

  async provision(req: ProvisionSandboxRequest): Promise<ProvisionSandboxResult> {
    const res = await this.workQueue.dispatchAndWait<{
      instanceRef: string;
      workerId?: string;
      image?: string;
      capabilities?: CliProbeResult[];
    }>(
      {
        sandboxId: req.sandboxId,
        taskId: req.taskId,
        environmentId: req.environment.id,
        kind: "provision",
        payload: {
          image: req.environment.builtImage ?? req.environment.spec.baseImage,
          spec: req.environment.spec,
          envVars: req.envVars,
          secretFiles: req.secretFiles,
          workspacePath: req.workspacePath,
          readOnlyWorkspace: req.readOnlyWorkspace,
        },
      },
      180_000,
    );
    return {
      instanceRef: res.instanceRef,
      workerId: res.workerId ?? null,
      image: res.image ?? req.environment.spec.baseImage,
      capabilities: res.capabilities ?? [],
    };
  }

  async exec(req: ExecSandboxRequest): Promise<ExecSandboxResult> {
    const timeoutMs = req.timeoutMs ?? 120_000;
    const res = await this.workQueue.dispatchAndWait<{
      exitCode: number | null;
      output: string;
      timedOut?: boolean;
    }>(
      {
        sandboxId: req.handle.sandboxId,
        taskId: req.handle.taskId,
        environmentId: req.handle.environmentId,
        kind: "exec",
        workerId: req.handle.workerId,
        payload: {
          instanceRef: req.handle.instanceRef,
          command: req.command,
          cwd: req.cwd ?? "/work",
          timeoutMs,
        },
      },
      timeoutMs + 30_000,
    );
    if (res.output && req.onData) {
      req.onData(Buffer.from(res.output, "utf8"));
    }
    return {
      exitCode: res.exitCode,
      output: res.output ?? "",
      timedOut: res.timedOut === true,
    };
  }

  async pause(handle: SandboxHandle): Promise<void> {
    await this.workQueue.dispatchAndWait(
      {
        sandboxId: handle.sandboxId,
        taskId: handle.taskId,
        environmentId: handle.environmentId,
        kind: "pause",
        workerId: handle.workerId,
        payload: { instanceRef: handle.instanceRef },
      },
      30_000,
    );
  }

  async resume(
    handle: SandboxHandle,
    opts?: { startupScript?: string },
  ): Promise<void> {
    await this.workQueue.dispatchAndWait(
      {
        sandboxId: handle.sandboxId,
        taskId: handle.taskId,
        environmentId: handle.environmentId,
        kind: "resume",
        workerId: handle.workerId,
        payload: {
          instanceRef: handle.instanceRef,
          startupScript: opts?.startupScript,
        },
      },
      60_000,
    );
  }

  async destroy(handle: SandboxHandle): Promise<void> {
    await this.workQueue
      .dispatchAndWait(
        {
          sandboxId: handle.sandboxId,
          taskId: handle.taskId,
          environmentId: handle.environmentId,
          kind: "destroy",
          workerId: handle.workerId,
          payload: { instanceRef: handle.instanceRef },
        },
        20_000,
      )
      .catch(() => {});
  }

  async fsOperation(
    handle: SandboxHandle,
    op: SandboxFsOperation,
  ): Promise<unknown> {
    return this.workQueue.dispatchAndWait(
      {
        sandboxId: handle.sandboxId,
        taskId: handle.taskId,
        environmentId: handle.environmentId,
        kind: op.kind,
        workerId: handle.workerId,
        payload: {
          instanceRef: handle.instanceRef,
          ...op.params,
        },
      },
      30_000,
    );
  }
}
