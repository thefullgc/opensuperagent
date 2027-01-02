import type { CliProbeResult, EnvironmentRecord } from "../types.js";

/**
 * How the sandbox accesses the task's workspace (`/work`).
 * - `host-shared`: Control Plane and sandbox share the same host filesystem path
 *   (e.g. Docker bind mount, Firecracker/Apple VZ virtio-fs, local bwrap).
 * - `remote-rpc`: Workspace lives inside the sandbox/cluster/VM and cannot be read
 *   directly from Control Plane disk (e.g. Remote Worker, Kubernetes Pod/PVC,
 *   networked MicroVM, E2B/Modal cloud sandbox). Control Plane exposes
 *   `_remote_read`/`_remote_write`/`_remote_edit` through `provider.fsOperation`.
 */
export type WorkspaceTransport = "host-shared" | "remote-rpc";

/** Coarse isolation boundary class for policy enforcement, UI display, and AI planning. */
export type IsolationLevel = "process" | "container" | "microvm" | "remote-cluster";

/** Normalized live runtime state returned by `provider.inspectState`. */
export type LiveSandboxState = "running" | "paused" | "stopped" | "missing";

/**
 * Explicit capability matrix advertised by every `SandboxProvider`.
 *
 * `RuntimeManager`, the Agent session layer (`pizza-agent`), and the Web Console
 * inspect these capabilities instead of hardcoding `if (kind === "docker")`,
 * allowing Docker, Remote Workers, Kubernetes Pods, MicroVMs (Firecracker, Kata,
 * gVisor, Apple Virtualization), and Cloud Sandboxes to plug in without core edits.
 */
export interface SandboxProviderCapabilities {
  /** Provider can build declarative OCI / rootfs artifacts locally from EnvironmentSpec. */
  supportsImageBuild: boolean;
  /** How workspace files are accessed from Control Plane. */
  workspaceTransport: WorkspaceTransport;
  /** Provider enforces kernel-level read-only workspace mount (`/work:ro`). */
  supportsReadOnlyMount: boolean;
  /** Provider can pause/hibernate/suspend a running sandbox and resume it later. */
  supportsPauseResume: boolean;
  /** Provider supports fast memory/disk snapshots (e.g. Firecracker MicroVM, CRIU). */
  supportsSnapshots: boolean;
  /** Provider supports pre-warmed sandbox slots for sub-second task claim. */
  supportsWarmPool: boolean;
  /** Provider can inspect runtime-installed binaries / FS diffs for Environment promotion. */
  supportsDeltaInspect: boolean;
  /** Provider can enumerate surviving live instances across Control Plane restarts. */
  supportsReconcile: boolean;
  /** Isolation tier provided by this runtime backend. */
  isolationLevel: IsolationLevel;
}

export interface ProviderHealthStatus {
  available: boolean;
  version?: string;
  reason?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface ProviderDescriptor {
  kind: string;
  displayName: string;
  capabilities: SandboxProviderCapabilities;
  health: ProviderHealthStatus;
}

export interface SecretFileInput {
  fileName: string;
  content: string;
}

/** Opaque handle identifying a provisioned sandbox inside its provider. */
export interface SandboxHandle {
  sandboxId: string;
  /** Provider-specific instance reference (Docker container ID, K8s `ns/pod`, MicroVM ID, etc.). */
  instanceRef: string;
  /** Optional worker/node identifier (e.g. remote worker ID or K8s node name). */
  workerId?: string | null;
  environmentId: string;
  taskId: string;
}

export interface BuildArtifactResult {
  image: string;
  specHash: string;
  log: string;
  cached: boolean;
}

export interface ProvisionSandboxRequest {
  sandboxId: string;
  taskId: string;
  environment: EnvironmentRecord;
  workspacePath: string;
  envVars: Record<string, string>;
  secretFiles: SecretFileInput[];
  /** HTTP(S) egress proxy URL reachable from inside the sandbox, if applicable. */
  proxyUrl?: string;
  /** Path to the EgressProxy MITM CA cert PEM (for container/VM trust injection). */
  caCertPath?: string | null;
  /** Optional persistent home/state volume identifier (for `lifecycle.mode = persistent`). */
  persistentVolumeName?: string;
  /** Kernel-enforced read-only workspace mount when the Agent has no write/edit permissions. */
  readOnlyWorkspace?: boolean;
  /** True when pre-warming an unclaimed slot for `lifecycle.mode = warm-pool`. */
  isWarmPool?: boolean;
  /** Optional snapshot reference to restore from (MicroVM / CRIU providers). */
  snapshotRef?: string;
}

export interface ProvisionSandboxResult {
  /** Opaque provider instance handle (container ID, K8s pod ref, VM ID). */
  instanceRef: string;
  workerId?: string | null;
  image: string;
  capabilities: CliProbeResult[];
  metadata?: Record<string, unknown>;
}

export interface ExecSandboxRequest {
  handle: SandboxHandle;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onData?: (chunk: Buffer) => void;
  logPath?: string;
}

export interface ExecSandboxResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

export interface SandboxFsOperation {
  kind: "fs_read" | "fs_write" | "fs_edit";
  params: Record<string, unknown>;
}

export interface SandboxDeltaResult {
  diffSummary: string[];
  installedBins: string[];
}

export interface ManagedSandboxInstance {
  instanceRef: string;
  sandboxId: string;
  taskId: string;
  environmentId: string;
  state: LiveSandboxState;
  image: string;
  workerId?: string | null;
}

export interface SandboxSnapshotResult {
  snapshotRef: string;
  createdAt: string;
  sizeBytes?: number;
}

/**
 * Core Runtime Execution Plane Service Provider Interface (SPI).
 *
 * Every isolated runtime backend implements this interface:
 * - Local Docker / OCI (`DockerSandboxProvider`, supports `runc`, gVisor `runsc`, Kata)
 * - Remote HA Pull Worker (`RemoteWorkerSandboxProvider`)
 * - Future Kubernetes Pod / Job (`K8sSandboxProvider`)
 * - Future MicroVM (`FirecrackerSandboxProvider`, `AppleVzSandboxProvider`)
 * - Future Cloud Sandboxes (`E2bSandboxProvider`, `ModalSandboxProvider`)
 */
export interface SandboxProvider {
  readonly kind: string;
  readonly displayName: string;
  readonly capabilities: SandboxProviderCapabilities;

  /**
   * Optional host reachable from inside sandboxes managed by this provider when
   * routing traffic through Control Plane's EgressProxy (e.g. `host.docker.internal`,
   * a Kubernetes ClusterIP Service DNS name, or a MicroVM host TAP gateway IP).
   */
  readonly egressProxyHost?: string;

  /**
   * Optional dynamic proxy URL builder for providers whose sandboxes reach
   * Control Plane's EgressProxy via cluster DNS or per-VM TAP gateway IPs
   * (takes precedence over static `egressProxyHost`).
   */
  resolveProxyUrl?(input: {
    sandboxId: string;
    proxyToken: string;
    proxyPort: number;
  }): string | undefined;

  /** Check availability / connectivity of the underlying runtime engine. */
  checkHealth(): Promise<ProviderHealthStatus>;

  /** Optional fast synchronous health snapshot (e.g. live remote worker count from DB). */
  getLiveHealth?(): ProviderHealthStatus;

  /** Build or prepare the declarative artifact (OCI image, VM rootfs, template). */
  buildArtifact?(
    env: EnvironmentRecord,
    opts?: { force?: boolean; onLog?: (chunk: string) => void },
  ): Promise<BuildArtifactResult>;

  /** Provision a live isolated sandbox instance. */
  provision(req: ProvisionSandboxRequest): Promise<ProvisionSandboxResult>;

  /** Execute a command inside a running sandbox. */
  exec(req: ExecSandboxRequest): Promise<ExecSandboxResult>;

  /** Inspect live state of a provisioned sandbox handle. */
  inspectState?(handle: SandboxHandle): Promise<LiveSandboxState>;

  /** Pause / hibernate / suspend a sandbox while preserving its filesystem/memory state. */
  pause?(handle: SandboxHandle): Promise<void>;

  /** Resume a paused / hibernated sandbox and optionally run `startupScript`. */
  resume?(handle: SandboxHandle, opts?: { startupScript?: string }): Promise<void>;

  /** Capture a point-in-time snapshot of a sandbox (for MicroVM / CRIU fast-restore). */
  snapshot?(handle: SandboxHandle): Promise<SandboxSnapshotResult>;

  /** Destroy a sandbox and release all ephemeral compute/secret/network resources. */
  destroy(handle: SandboxHandle): Promise<void>;

  /** Update mounted secret files in-place (used when claiming a warm-pool slot). */
  syncSecretFiles?(sandboxId: string, secretFiles: SecretFileInput[]): Promise<void>;

  /**
   * Proxy filesystem operations into sandboxes whose `workspaceTransport` is `"remote-rpc"`
   * (Remote Worker, K8s Pod, Cloud Sandbox, or MicroVM without host virtio-fs).
   */
  fsOperation?(handle: SandboxHandle, op: SandboxFsOperation): Promise<unknown>;

  /** Inspect runtime-installed packages / filesystem diff for Promote-to-Environment. */
  inspectDelta?(handle: SandboxHandle): Promise<SandboxDeltaResult>;

  /** List surviving managed instances for startup crash-recovery reconciliation. */
  listManagedInstances?(): Promise<ManagedSandboxInstance[]>;
}

/**
 * Dynamic registry of pluggable `SandboxProvider` implementations.
 */
export class SandboxProviderRegistry {
  private readonly providers = new Map<string, SandboxProvider>();
  private readonly lastHealth = new Map<string, ProviderHealthStatus>();

  register(provider: SandboxProvider): void {
    this.providers.set(provider.kind, provider);
  }

  unregister(kind: string): boolean {
    this.lastHealth.delete(kind);
    return this.providers.delete(kind);
  }

  get(kind: string): SandboxProvider | undefined {
    return this.providers.get(kind);
  }

  require(kind: string): SandboxProvider {
    const provider = this.providers.get(kind);
    if (!provider) {
      const available = [...this.providers.keys()].join(", ") || "(none)";
      throw new Error(
        `Runtime provider "${kind}" is not registered (available: ${available})`,
      );
    }
    return provider;
  }

  has(kind: string): boolean {
    return this.providers.has(kind);
  }

  list(): SandboxProvider[] {
    return [...this.providers.values()];
  }

  setCachedHealth(kind: string, health: ProviderHealthStatus): void {
    this.lastHealth.set(kind, health);
  }

  getCachedHealth(kind: string): ProviderHealthStatus {
    return (
      this.lastHealth.get(kind) ?? {
        available: false,
        reason: "Health check not yet run",
      }
    );
  }

  async refreshAllHealth(): Promise<Map<string, ProviderHealthStatus>> {
    const results = new Map<string, ProviderHealthStatus>();
    await Promise.all(
      this.list().map(async (p) => {
        try {
          const health = await p.checkHealth();
          this.lastHealth.set(p.kind, health);
          results.set(p.kind, health);
        } catch (err) {
          const health: ProviderHealthStatus = {
            available: false,
            reason: err instanceof Error ? err.message : String(err),
          };
          this.lastHealth.set(p.kind, health);
          results.set(p.kind, health);
        }
      }),
    );
    return results;
  }

  describeAll(): ProviderDescriptor[] {
    return this.list().map((p) => ({
      kind: p.kind,
      displayName: p.displayName,
      capabilities: p.capabilities,
      health: p.getLiveHealth ? p.getLiveHealth() : this.getCachedHealth(p.kind),
    }));
  }
}
