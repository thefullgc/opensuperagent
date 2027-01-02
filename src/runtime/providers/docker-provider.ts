import type { EnvironmentRecord } from "../../types.js";
import type { DockerRuntimeWorker } from "../docker-worker.js";
import type {
  BuildArtifactResult,
  ExecSandboxRequest,
  ExecSandboxResult,
  LiveSandboxState,
  ManagedSandboxInstance,
  ProviderHealthStatus,
  ProvisionSandboxRequest,
  ProvisionSandboxResult,
  SandboxDeltaResult,
  SandboxHandle,
  SandboxProvider,
  SandboxProviderCapabilities,
  SecretFileInput,
} from "../provider.js";

export const LOCAL_DOCKER_WORKER_ID = "local-docker";

function normalizeDockerState(raw: string | null): LiveSandboxState {
  if (raw === "running") return "running";
  if (raw === "paused") return "paused";
  if (raw === "exited" || raw === "created") return "stopped";
  return "missing";
}

/**
 * Local Docker / OCI `SandboxProvider`.
 *
 * Also supports OCI alternative runtimes (gVisor `runsc`, Kata Containers MicroVM)
 * via `spec.providerConfig.runtimeClass`.
 */
export class DockerSandboxProvider implements SandboxProvider {
  readonly kind = "docker";
  readonly displayName = "Local Docker / OCI";
  readonly egressProxyHost = "host.docker.internal";
  readonly capabilities: SandboxProviderCapabilities = {
    supportsImageBuild: true,
    workspaceTransport: "host-shared",
    supportsReadOnlyMount: true,
    supportsPauseResume: true,
    supportsSnapshots: false,
    supportsWarmPool: true,
    supportsDeltaInspect: true,
    supportsReconcile: true,
    isolationLevel: "container",
  };

  constructor(private readonly docker: DockerRuntimeWorker) {}

  async checkHealth(): Promise<ProviderHealthStatus> {
    const status = await this.docker.checkAvailability();
    return {
      available: status.available,
      version: status.version,
      reason: status.reason,
    };
  }

  async buildArtifact(
    env: EnvironmentRecord,
    opts?: { force?: boolean; onLog?: (chunk: string) => void },
  ): Promise<BuildArtifactResult> {
    return this.docker.buildEnvironment(env, opts);
  }

  async provision(req: ProvisionSandboxRequest): Promise<ProvisionSandboxResult> {
    const res = await this.docker.provision({
      sandboxId: req.sandboxId,
      taskId: req.taskId,
      environment: req.environment,
      workspacePath: req.workspacePath,
      envVars: req.envVars,
      secretFiles: req.secretFiles,
      proxyUrlForDocker: req.proxyUrl,
      caCertPath: req.caCertPath,
      persistentVolumeName: req.persistentVolumeName,
      readOnlyWorkspace: req.readOnlyWorkspace,
      isWarmPool: req.isWarmPool,
    });
    return {
      instanceRef: res.containerId,
      workerId: LOCAL_DOCKER_WORKER_ID,
      image: res.image,
      capabilities: res.capabilities,
    };
  }

  async exec(req: ExecSandboxRequest): Promise<ExecSandboxResult> {
    return this.docker.exec({
      containerId: req.handle.instanceRef,
      command: req.command,
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      onData: req.onData,
      logPath: req.logPath,
    });
  }

  async inspectState(handle: SandboxHandle): Promise<LiveSandboxState> {
    return normalizeDockerState(await this.docker.inspectState(handle.instanceRef));
  }

  async pause(handle: SandboxHandle): Promise<void> {
    await this.docker.pause(handle.instanceRef);
  }

  async resume(
    handle: SandboxHandle,
    opts?: { startupScript?: string },
  ): Promise<void> {
    await this.docker.resume(handle.instanceRef, opts?.startupScript);
  }

  async destroy(handle: SandboxHandle): Promise<void> {
    await this.docker.destroy(handle.instanceRef, handle.sandboxId);
  }

  async syncSecretFiles(
    sandboxId: string,
    secretFiles: SecretFileInput[],
  ): Promise<void> {
    this.docker.writeSecretFiles(sandboxId, secretFiles);
  }

  async inspectDelta(handle: SandboxHandle): Promise<SandboxDeltaResult> {
    return this.docker.inspectPackageDelta(handle.instanceRef);
  }

  async listManagedInstances(): Promise<ManagedSandboxInstance[]> {
    const containers = await this.docker.listManagedContainers();
    return containers.map((c) => ({
      instanceRef: c.containerId,
      sandboxId: c.sandboxId,
      taskId: c.taskId,
      environmentId: c.environmentId,
      state: normalizeDockerState(c.state),
      image: c.image,
      workerId: LOCAL_DOCKER_WORKER_ID,
    }));
  }
}
