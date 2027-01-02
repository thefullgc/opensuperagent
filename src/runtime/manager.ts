import { hostname, arch, platform } from "node:os";
import { mkdirSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { HttpError } from "../channels/http.js";
import type { Store } from "../storage/index.js";
import type { DataPaths } from "../paths.js";
import type { SettingsStore } from "../settings/store.js";
import type { EventBus } from "../events/bus.js";
import type {
  CliProbeResult,
  EnvironmentRecord,
  SandboxRecord,
  Task,
} from "../types.js";
import type {
  ShellExecRequest,
  ShellExecResult,
  ShellExecutor,
} from "../execution/backend/types.js";
import { newId, nowIso } from "../ids.js";
import { EgressProxy } from "./egress-proxy.js";
import { DockerRuntimeWorker, type DockerRunner } from "./docker-worker.js";
import { WorkQueue } from "./work-queue.js";
import {
  SandboxProviderRegistry,
  type ProviderDescriptor,
  type SandboxDeltaResult,
  type SandboxHandle,
  type SandboxProvider,
} from "./provider.js";
import { DockerSandboxProvider } from "./providers/docker-provider.js";
import { RemoteWorkerSandboxProvider } from "./providers/remote-provider.js";
import {
  computeEnvironmentHash,
  computeRuntimeBootHash,
  formatRuntimeCapabilitiesPrompt,
} from "./spec.js";

const MAX_AUTO_HEAL_RESTARTS = 3;

export interface RuntimeHealthSummary {
  /** Pluggable runtime providers registered in this Control Plane (Docker, Remote, K8s, MicroVM, etc.). */
  providers: ProviderDescriptor[];
  egressProxyPort: number;
  egressCaReady: boolean;
  environments: number;
  activeSandboxes: number;
  pausedSandboxes: number;
  warmPoolReady: number;
  onlineWorkers: number;
  queuedWorkItems: number;
}

interface WarmPoolSlot {
  sandboxId: string;
  environmentId: string;
  providerKind: string;
  instanceRef: string;
  workerId: string | null;
  workspacePath: string;
  image: string;
  bootHash: string;
  capabilities: CliProbeResult[];
  proxyToken: string;
}

function toSandboxHandle(sbx: SandboxRecord): SandboxHandle {
  return {
    sandboxId: sbx.id,
    instanceRef: sbx.instanceRef ?? "",
    workerId: sbx.workerId,
    environmentId: sbx.environmentId,
    taskId: sbx.taskId,
  };
}

/**
 * Decoupled RuntimeManager: orchestrates Environments, Vault credential projection,
 * Egress Proxy, pluggable `SandboxProvider` backends (Docker/OCI, Remote HA Worker,
 * future Kubernetes Pods, MicroVMs, Cloud Sandboxes), Startup Reconcile,
 * Warm Pools, Idle Pause/Resume, and Self-Healing.
 *
 * The Agent Brain (Pizza) always stays in Control Plane; this manager owns the Hands
 * exclusively through the `SandboxProvider` SPI.
 */
export class RuntimeManager {
  readonly egressProxy: EgressProxy;
  readonly docker: DockerRuntimeWorker;
  readonly workQueue: WorkQueue;
  readonly providers: SandboxProviderRegistry;

  private started = false;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private readonly buildingEnvs = new Map<string, Promise<EnvironmentRecord>>();
  private readonly provisioningTasks = new Map<string, Promise<SandboxRecord>>();
  private readonly sandboxLocks = new Map<string, Promise<void>>();
  private readonly activeExecs = new Map<string, number>();
  private readonly warmPools = new Map<string, WarmPoolSlot[]>();
  private replenishing: Promise<number> | null = null;
  private maintenanceInFlight: Promise<{
    reaped: number;
    paused: number;
    healed: number;
  }> | null = null;

  constructor(
    private readonly store: Store,
    private readonly paths: DataPaths,
    private readonly settings: SettingsStore,
    private readonly events: EventBus,
    opts?: {
      dockerRunner?: DockerRunner;
      extraProviders?: SandboxProvider[];
    },
  ) {
    this.egressProxy = new EgressProxy((audit) => {
      if (audit.action !== "allowed") {
        this.events.emit({
          scope: audit.taskId,
          kind: "egress_blocked",
          summary: `Blocked ${audit.method} ${audit.host}:${audit.port} (${audit.reason ?? audit.action})`,
          payload: audit,
        });
      }
    });
    this.docker = new DockerRuntimeWorker(this.paths, opts?.dockerRunner);
    this.workQueue = new WorkQueue(this.store);
    this.providers = new SandboxProviderRegistry();
    this.providers.register(new DockerSandboxProvider(this.docker));
    this.providers.register(new RemoteWorkerSandboxProvider(this.store, this.workQueue));
    for (const extra of opts?.extraProviders ?? []) {
      this.providers.register(extra);
    }
  }

  /** Register a pluggable SandboxProvider (e.g. Kubernetes Pod, Firecracker MicroVM, E2B). */
  registerProvider(provider: SandboxProvider): void {
    this.providers.register(provider);
    if (this.started) {
      void provider
        .checkHealth()
        .then((h) => this.providers.setCachedHealth(provider.kind, h))
        .catch(() => {});
    }
  }

  /** Describe all registered providers along with their capabilities and live health. */
  listProviders(): ProviderDescriptor[] {
    return this.providers.describeAll();
  }

  /** True when the given provider supports local artifact/image builds and is currently available. */
  supportsArtifactBuild(kind: string): boolean {
    const provider = this.providers.get(kind);
    return Boolean(
      provider?.capabilities.supportsImageBuild &&
        this.providers.getCachedHealth(provider.kind).available,
    );
  }

  /**
   * True when the Environment's provider cannot share Control Plane's host workspace path
   * directly (e.g. Remote Worker, Kubernetes Pod, networked MicroVM, Cloud Sandbox) and
   * therefore requires `_remote_read`/`_remote_write`/`_remote_edit` RPC tools.
   */
  usesRemoteWorkspace(environmentId: string): boolean {
    const env = this.store.environments.get(environmentId);
    if (!env) return false;
    const provider = this.providers.get(env.spec.kind);
    return provider ? provider.capabilities.workspaceTransport === "remote-rpc" : false;
  }

  private resolveProvider(kind: string): SandboxProvider {
    const provider = this.providers.get(kind);
    if (!provider) {
      const available = this.providers
        .list()
        .map((p) => p.kind)
        .join(", ");
      throw new HttpError(
        501,
        `Runtime provider "${kind}" is not installed/registered (available: ${available})`,
      );
    }
    return provider;
  }

  private proxyUrlForProvider(
    provider: SandboxProvider,
    sandboxId: string,
    proxyToken: string,
  ): string | undefined {
    if (!this.egressProxy.port) return undefined;
    if (provider.resolveProxyUrl) {
      return provider.resolveProxyUrl({
        sandboxId,
        proxyToken,
        proxyPort: this.egressProxy.port,
      });
    }
    if (!provider.egressProxyHost) return undefined;
    const auth = `${encodeURIComponent(sandboxId)}:${proxyToken}`;
    return `http://${auth}@${provider.egressProxyHost}:${this.egressProxy.port}`;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const healthMap = await this.providers.refreshAllHealth();
    const needsNonLoopbackProxy = this.providers.list().some((p) => {
      const h = healthMap.get(p.kind);
      return Boolean(h?.available && p.egressProxyHost);
    });

    const caDir = join(this.paths.root, "run", "egress-ca");
    try {
      await this.egressProxy.start(
        needsNonLoopbackProxy ? "0.0.0.0" : "127.0.0.1",
        0,
        caDir,
      );
    } catch {
      await this.egressProxy.start("127.0.0.1", 0, caDir);
    }

    // Always reconcile persisted DB state on startup (even when local runtimes are unavailable):
    // reset stuck 'building' envs, cancel orphaned pre-restart queued/leased work items, and fail stuck 'provisioning' sandboxes.
    this.reconcileDatabaseOnStartup();

    for (const provider of this.providers.list()) {
      const h = healthMap.get(provider.kind);
      if (h?.available && provider.capabilities.workspaceTransport === "host-shared") {
        this.store.runtimeWorkers.registerWorker({
          id: `local-${provider.kind}`,
          name: `${provider.displayName} (${hostname()})`,
          mode: "local",
          labels: {
            local: "true",
            provider: provider.kind,
            isolation: provider.capabilities.isolationLevel,
            os: platform(),
            arch: arch(),
          },
          capacity: 16,
          metadata: {
            provider: provider.kind,
            providerVersion: h.version ?? "unknown",
            isolationLevel: provider.capabilities.isolationLevel,
            hostname: hostname(),
            platform: platform(),
            arch: arch(),
          },
        });
      }
    }

    await this.reconcileOnStartup();

    this.reconcileTimer = setInterval(() => {
      void this.maintenanceTick();
    }, 30_000);
    this.reconcileTimer.unref();
  }

  private reconcileDatabaseOnStartup(): void {
    for (const env of this.store.environments.list()) {
      if (env.buildStatus === "building") {
        this.store.environments.updateBuildState(env.id, {
          buildStatus: "failed",
          buildLog: "Control plane restarted while image build was in progress.",
        });
      }
    }
    this.store.runtimeWorkers.cancelAllPendingWorkItems();
    for (const sbx of this.store.sandboxes.list({ status: "provisioning" })) {
      this.store.sandboxes.update(sbx.id, {
        status: "failed",
        instanceRef: null,
        lastError: "Control plane restarted while sandbox was provisioning",
      });
    }
  }

  async close(): Promise<void> {
    this.started = false;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    this.workQueue.close();
    const inflight: Promise<unknown>[] = [
      ...(this.replenishing ? [this.replenishing] : []),
      ...(this.maintenanceInFlight ? [this.maintenanceInFlight] : []),
      ...this.buildingEnvs.values(),
      ...this.provisioningTasks.values(),
    ];
    if (inflight.length > 0) {
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise((r) => setTimeout(r, 5_000)),
      ]);
    }
    // Clean up unclaimed idle warm pool slots & temp warm workspaces (never touch active Task sandboxes!)
    for (const slots of this.warmPools.values()) {
      for (const slot of slots) {
        await this.destroyWarmSlot(slot);
      }
    }
    this.warmPools.clear();
    await this.egressProxy.close();
    // Deliberately DO NOT kill running sandboxes on Control Plane shutdown!
    // Surviving instances are reclaimed by reconcileOnStartup().
  }

  private async withSandboxLock<T>(sandboxId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sandboxLocks.get(sandboxId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => next);
    this.sandboxLocks.set(sandboxId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.sandboxLocks.get(sandboxId) === tail) {
        this.sandboxLocks.delete(sandboxId);
      }
    }
  }

  private async destroyWarmSlot(slot: WarmPoolSlot): Promise<void> {
    const provider = this.providers.get(slot.providerKind);
    if (provider) {
      await provider
        .destroy({
          sandboxId: slot.sandboxId,
          instanceRef: slot.instanceRef,
          workerId: slot.workerId,
          environmentId: slot.environmentId,
          taskId: `warm:${slot.environmentId}`,
        })
        .catch(() => {});
    }
    try {
      rmSync(slot.workspacePath, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  async evictWarmPoolForEnv(envId: string): Promise<void> {
    const slots = this.warmPools.get(envId);
    if (!slots) return;
    this.warmPools.delete(envId);
    for (const slot of slots) {
      await this.destroyWarmSlot(slot);
    }
  }

  health(): RuntimeHealthSummary {
    const sandboxes = this.store.sandboxes.listLive();
    const workers = this.store.runtimeWorkers.listWorkers();
    let warmPoolReady = 0;
    for (const slots of this.warmPools.values()) warmPoolReady += slots.length;
    return {
      providers: this.providers.describeAll(),
      egressProxyPort: this.egressProxy.port,
      egressCaReady: Boolean(this.egressProxy.caCertPath),
      environments: this.store.environments.list().length,
      activeSandboxes: sandboxes.filter((s) => s.status === "running").length,
      pausedSandboxes: sandboxes.filter((s) => s.status === "paused").length,
      warmPoolReady,
      onlineWorkers: workers.filter((w) => w.status === "online").length,
      queuedWorkItems: this.store.runtimeWorkers.listQueuedWorkItems().length,
    };
  }

  /** Build and cache the declarative artifact (OCI image / rootfs) for an environment profile. */
  async buildEnvironment(
    envId: string,
    opts?: { force?: boolean },
  ): Promise<EnvironmentRecord> {
    const inflight = this.buildingEnvs.get(envId);
    if (inflight) return inflight;

    const task = (async () => {
      const env = this.store.environments.get(envId);
      if (!env) throw new HttpError(404, `Unknown environment: ${envId}`);
      const provider = this.resolveProvider(env.spec.kind);

      if (!provider.capabilities.supportsImageBuild || !provider.buildArtifact) {
        const res = provider.buildArtifact
          ? await provider.buildArtifact(env, opts)
          : {
              image: env.spec.baseImage,
              specHash: computeEnvironmentHash(env.spec),
              log: `${provider.displayName} environment ready (no local artifact build required).`,
              cached: true,
            };
        this.store.environments.updateBuildState(envId, {
          buildStatus: "ready",
          builtImage: res.image,
          specHash: res.specHash,
          buildLog: res.log,
          lastBuiltAt: nowIso(),
        });
        return this.store.environments.get(envId)!;
      }

      let health = this.providers.getCachedHealth(provider.kind);
      if (!health.available) {
        health = await provider.checkHealth();
        this.providers.setCachedHealth(provider.kind, health);
      }
      if (!health.available) {
        const msg = `${provider.displayName} is unavailable: ${health.reason ?? "runtime not reachable"}`;
        this.store.environments.updateBuildState(envId, {
          buildStatus: "failed",
          buildLog: msg,
        });
        throw new HttpError(503, msg);
      }

      this.store.environments.updateBuildState(envId, {
        buildStatus: "building",
        buildLog: `Starting ${provider.displayName} artifact build…`,
      });
      this.events.emit({
        scope: "system",
        kind: "runtime",
        summary: `Building environment ${env.name} (${env.id})`,
      });
      try {
        const res = await provider.buildArtifact(env, { force: opts?.force });
        this.store.environments.updateBuildState(envId, {
          buildStatus: "ready",
          builtImage: res.image,
          specHash: res.specHash,
          buildLog: this.settings.redact(res.log),
          lastBuiltAt: nowIso(),
        });
        this.events.emit({
          scope: "system",
          kind: "runtime",
          summary: `Environment ${env.id} ready (${res.image}${res.cached ? ", cached" : ""})`,
        });
        if (
          env.spec.lifecycle.mode === "warm-pool" &&
          provider.capabilities.supportsWarmPool
        ) {
          void this.replenishWarmPools().catch(() => {});
        }
        return this.store.environments.get(envId)!;
      } catch (err) {
        const message = this.settings.redact(
          err instanceof Error ? err.message : String(err),
        );
        this.store.environments.updateBuildState(envId, {
          buildStatus: "failed",
          buildLog: message,
        });
        this.events.emit({
          scope: "system",
          kind: "error",
          summary: `Environment ${env.id} build failed: ${message.slice(0, 240)}`,
        });
        throw err;
      }
    })();

    this.buildingEnvs.set(envId, task);
    try {
      return await task;
    } finally {
      this.buildingEnvs.delete(envId);
    }
  }

  /**
   * Ensure the task has a running isolated Sandbox if its Agent binds an `environmentId`.
   * Returns null if the task does not use an isolated Environment (falls back to default backend).
   */
  async ensureTaskSandbox(task: Task): Promise<SandboxRecord | null> {
    const envId = task.definition.environmentId;
    if (!envId) return null;

    const inflight = this.provisioningTasks.get(task.id);
    if (inflight) return inflight;

    const promise = this.ensureTaskSandboxInner(task, envId);
    this.provisioningTasks.set(task.id, promise);
    try {
      return await promise;
    } finally {
      this.provisioningTasks.delete(task.id);
    }
  }

  private async ensureTaskSandboxInner(
    task: Task,
    envId: string,
  ): Promise<SandboxRecord> {
    const env = this.store.environments.get(envId);
    if (!env) {
      throw new Error(
        `Agent ${task.definition.id} references missing environment: ${envId}`,
      );
    }
    const provider = this.resolveProvider(env.spec.kind);

    const existing = this.store.sandboxes.findByTask(task.id);
    if (
      existing &&
      existing.status === "failed" &&
      existing.restartCount >= MAX_AUTO_HEAL_RESTARTS
    ) {
      throw new Error(
        `Sandbox ${existing.id} exceeded auto-heal restart limit (${MAX_AUTO_HEAL_RESTARTS}): ${existing.lastError ?? "failed"}`,
      );
    }
    if (existing && existing.status === "running") {
      const existingProvider = this.providers.get(existing.provider);
      if (existingProvider?.inspectState && existing.instanceRef) {
        const liveState = await existingProvider.inspectState(toSandboxHandle(existing));
        if (liveState === "running") {
          this.store.sandboxes.touch(existing.id);
          return existing;
        }
        if (liveState === "paused") {
          return this.resumeSandbox(existing.id);
        }
        // Instance vanished or exited unexpectedly — self-heal!
        return this.recreateSandbox(
          existing,
          task,
          env,
          `sandbox state=${liveState}`,
        );
      }
      this.store.sandboxes.touch(existing.id);
      return existing;
    }
    if (existing && existing.status === "paused") {
      return this.resumeSandbox(existing.id);
    }

    // Build artifact if the provider requires local image/rootfs builds
    let readyEnv = env;
    if (provider.capabilities.supportsImageBuild) {
      const expectedHash = computeEnvironmentHash(env.spec);
      if (
        env.buildStatus !== "ready" ||
        env.specHash !== expectedHash ||
        !env.builtImage
      ) {
        readyEnv = await this.buildEnvironment(env.id);
      }
    }

    // Sub-second Warm Pool claim when supported & eligible
    if (provider.capabilities.supportsWarmPool) {
      const claimed = await this.tryClaimWarmPool(task, readyEnv, provider);
      if (claimed) return claimed;
    }

    const vaultIds = [...new Set(task.definition.vaultIds ?? [])];
    const sbx = this.store.sandboxes.create({
      taskId: task.id,
      environmentId: readyEnv.id,
      provider: provider.kind,
      workerId: null,
      status: "provisioning",
      image: readyEnv.builtImage ?? readyEnv.spec.baseImage,
      workspacePath: task.workspacePath,
      vaultIds,
    });

    return this.bootSandbox(sbx, task, readyEnv, provider);
  }

  private async bootSandbox(
    sbx: SandboxRecord,
    task: Task,
    env: EnvironmentRecord,
    provider: SandboxProvider,
  ): Promise<SandboxRecord> {
    const resolvedCreds = this.settings.resolveVaultCredentials(sbx.vaultIds);
    const proxyCreds = resolvedCreds.filter((c) => c.kind === "env_proxy");
    const directCreds = resolvedCreds.filter((c) => c.kind === "env_direct");
    const fileCreds = resolvedCreds.filter((c) => c.kind === "secret_file");

    const egress = this.egressProxy.registerSandbox({
      sandboxId: sbx.id,
      taskId: task.id,
      network: env.spec.network,
      proxyCredentials: proxyCreds,
    });

    // 4-layer env merge: Environment < Agent < Direct Secrets < Proxy Placeholders
    const mergedEnv: Record<string, string> = {
      ...(env.spec.env ?? {}),
      ...(task.definition.env ?? {}),
      OSA_TASK_ID: task.id,
      OSA_AGENT_ID: task.definition.id,
      OSA_ENV_ID: env.id,
    };
    for (const c of directCreds) {
      if (c.envVar) mergedEnv[c.envVar] = c.value;
    }
    for (const [k, v] of Object.entries(egress.placeholderEnv)) {
      mergedEnv[k] = v;
    }
    const secretFiles = fileCreds
      .filter((c) => Boolean(c.fileName))
      .map((c) => ({ fileName: c.fileName!, content: c.value }));

    const proxyUrl = this.proxyUrlForProvider(provider, sbx.id, egress.token);
    if (proxyCreds.length > 0 && !proxyUrl) {
      this.egressProxy.unregisterSandbox(sbx.id);
      const msg = `Runtime provider "${provider.kind}" has no reachable egress proxy for env_proxy credentials (${proxyCreds.map((c) => c.envVar ?? c.id).join(", ")})`;
      this.store.sandboxes.update(sbx.id, {
        status: "failed",
        lastError: msg,
      });
      throw new HttpError(400, msg);
    }

    try {
      const readOnlyWorkspace =
        !task.definition.tools.includes("_write") &&
        !task.definition.tools.includes("_edit");
      const persistentVolumeName =
        env.spec.lifecycle.mode === "persistent"
          ? `osa-home-${env.id}-${task.definition.id}`
              .toLowerCase()
              .replace(/[^a-z0-9-]+/g, "-")
              .replace(/-+/g, "-")
              .replace(/^-|-$/g, "")
              .slice(0, 63)
          : undefined;

      const res = await provider.provision({
        sandboxId: sbx.id,
        taskId: task.id,
        environment: env,
        workspacePath: task.workspacePath,
        envVars: mergedEnv,
        secretFiles,
        proxyUrl,
        caCertPath: this.egressProxy.caCertPath,
        persistentVolumeName,
        readOnlyWorkspace,
      });

      const updated = this.store.sandboxes.update(sbx.id, {
        status: "running",
        instanceRef: res.instanceRef,
        workerId: res.workerId ?? sbx.workerId,
        image: res.image,
        capabilities: res.capabilities,
        lastActiveAt: nowIso(),
        lastError: null,
      })!;
      this.events.emit({
        scope: task.id,
        kind: "runtime",
        summary: `Isolated ${provider.displayName} sandbox ${sbx.id} started (${env.id} · ${res.image}${readOnlyWorkspace ? " · /work:ro" : ""})`,
        payload: {
          sandboxId: sbx.id,
          environmentId: env.id,
          provider: provider.kind,
          isolationLevel: provider.capabilities.isolationLevel,
          readOnlyWorkspace,
          capabilities: res.capabilities,
        },
      });
      return updated;
    } catch (err) {
      const msg = this.settings.redact(
        err instanceof Error ? err.message : String(err),
      );
      this.egressProxy.unregisterSandbox(sbx.id);
      this.store.sandboxes.update(sbx.id, {
        status: "failed",
        lastError: msg.slice(0, 1000),
      });
      throw err;
    }
  }

  private async recreateSandbox(
    prev: SandboxRecord,
    task: Task,
    env: EnvironmentRecord,
    reason: string,
  ): Promise<SandboxRecord> {
    return this.withSandboxLock(prev.id, async () => {
      const latest = this.store.sandboxes.get(prev.id);
      if (!latest || latest.status === "destroyed") {
        throw new Error(`Sandbox ${prev.id} was destroyed before auto-heal`);
      }
      if (latest.restartCount >= MAX_AUTO_HEAL_RESTARTS) {
        this.store.sandboxes.update(latest.id, {
          status: "failed",
          lastError: `Exceeded max auto-heal restarts (${MAX_AUTO_HEAL_RESTARTS}): ${reason}`,
        });
        throw new Error(
          `Sandbox ${latest.id} failed repeatedly (${reason}); auto-heal limit reached`,
        );
      }
      const prevProvider = this.providers.get(latest.provider);
      if (latest.instanceRef && prevProvider) {
        await prevProvider.destroy(toSandboxHandle(latest)).catch(() => {});
      }
      const nextRestart = latest.restartCount + 1;
      this.store.sandboxes.update(latest.id, {
        status: "provisioning",
        instanceRef: null,
        restartCount: nextRestart,
        lastError: reason,
      });
      this.events.emit({
        scope: task.id,
        kind: "runtime_heal",
        summary: `Auto-healing sandbox ${latest.id} (attempt ${nextRestart}/${MAX_AUTO_HEAL_RESTARTS}): ${reason}`,
        payload: { sandboxId: latest.id, restartCount: nextRestart, reason },
      });
      const fresh = this.store.sandboxes.get(latest.id)!;
      const provider = this.resolveProvider(env.spec.kind);
      return this.bootSandbox(fresh, task, env, provider);
    });
  }

  async pauseSandbox(sandboxId: string): Promise<SandboxRecord> {
    return this.withSandboxLock(sandboxId, async () => {
      const sbx = this.store.sandboxes.get(sandboxId);
      if (!sbx) throw new HttpError(404, `Sandbox not found: ${sandboxId}`);
      if (sbx.status === "paused") return sbx;
      if (sbx.status === "destroyed" || sbx.status === "failed" || !sbx.instanceRef) {
        throw new HttpError(409, `Sandbox ${sbx.id} cannot be paused (status=${sbx.status})`);
      }
      if ((this.activeExecs.get(sbx.id) ?? 0) > 0) {
        throw new HttpError(409, `Sandbox ${sbx.id} has active exec commands in flight`);
      }
      const provider = this.resolveProvider(sbx.provider);
      if (!provider.capabilities.supportsPauseResume || !provider.pause) {
        throw new HttpError(
          400,
          `Runtime provider "${provider.kind}" does not support pause/resume`,
        );
      }
      await provider.pause(toSandboxHandle(sbx));
      const updated = this.store.sandboxes.update(sbx.id, { status: "paused" })!;
      this.events.emit({
        scope: sbx.taskId,
        kind: "runtime",
        summary: `Sandbox ${sbx.id} paused to conserve resources`,
      });
      return updated;
    });
  }

  async resumeSandbox(sandboxId: string): Promise<SandboxRecord> {
    return this.withSandboxLock(sandboxId, async () => {
      const sbx = this.store.sandboxes.get(sandboxId);
      if (!sbx) throw new HttpError(404, `Sandbox not found: ${sandboxId}`);
      if (sbx.status === "destroyed" || sbx.status === "failed" || !sbx.instanceRef) {
        throw new HttpError(409, `Sandbox ${sbx.id} cannot be resumed (status=${sbx.status})`);
      }
      const provider = this.resolveProvider(sbx.provider);
      if (!provider.capabilities.supportsPauseResume || !provider.resume) {
        throw new HttpError(
          400,
          `Runtime provider "${provider.kind}" does not support pause/resume`,
        );
      }
      const env = this.store.environments.get(sbx.environmentId);
      await provider.resume(toSandboxHandle(sbx), {
        startupScript: env?.spec.startupScript,
      });
      const updated = this.store.sandboxes.update(sbx.id, {
        status: "running",
        lastActiveAt: nowIso(),
      })!;
      this.events.emit({
        scope: sbx.taskId,
        kind: "runtime",
        summary: `Sandbox ${sbx.id} resumed`,
      });
      return updated;
    });
  }

  async destroySandbox(sandboxId: string, reason = "cleanup"): Promise<void> {
    return this.withSandboxLock(sandboxId, async () => {
      const sbx = this.store.sandboxes.get(sandboxId);
      if (!sbx || sbx.status === "destroyed") return;
      this.egressProxy.unregisterSandbox(sbx.id);
      try {
        const provider = this.providers.get(sbx.provider);
        if (provider && sbx.instanceRef) {
          await provider.destroy(toSandboxHandle(sbx));
        }
      } finally {
        this.store.sandboxes.update(sbx.id, {
          status: "destroyed",
          instanceRef: null,
          lastError:
            reason === "cleanup" || reason === "task_settled" ? null : reason,
        });
      }
    });
  }

  /** Inspect runtime-installed packages / filesystem diff via the sandbox's provider. */
  async inspectSandboxDelta(sandboxId: string): Promise<SandboxDeltaResult> {
    const sbx = this.store.sandboxes.get(sandboxId);
    if (!sbx?.instanceRef || sbx.status === "destroyed") {
      throw new HttpError(404, "Live sandbox not found");
    }
    const provider = this.resolveProvider(sbx.provider);
    if (!provider.capabilities.supportsDeltaInspect || !provider.inspectDelta) {
      throw new HttpError(
        400,
        `Runtime provider "${provider.kind}" does not support delta inspection`,
      );
    }
    return provider.inspectDelta(toSandboxHandle(sbx));
  }

  /** Called when a Task finishes/cancels: destroys ephemeral sandboxes, pauses persistent ones. */
  async onTaskSettled(taskId: string): Promise<void> {
    const sbx = this.store.sandboxes.findByTask(taskId);
    if (!sbx) return;
    const env = this.store.environments.get(sbx.environmentId);
    const provider = this.providers.get(sbx.provider);
    if (
      env?.spec.lifecycle.mode === "persistent" &&
      provider?.capabilities.supportsPauseResume
    ) {
      await this.pauseSandbox(sbx.id).catch(() => {});
    } else {
      await this.destroySandbox(sbx.id, "task_settled").catch(() => {});
    }
  }

  /** Proxy file operations into any `remote-rpc` sandbox (Remote Worker, K8s Pod, MicroVM, Cloud). */
  async remoteFs(
    sbx: SandboxRecord,
    kind: "fs_read" | "fs_write" | "fs_edit",
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (kind === "fs_write" || kind === "fs_edit") {
      const task = this.store.tasks.get(sbx.taskId);
      if (
        task &&
        !task.definition.tools.includes("_write") &&
        !task.definition.tools.includes("_edit")
      ) {
        throw new Error(`Read-only agent ${task.definition.id} cannot execute ${kind}`);
      }
    }
    this.activeExecs.set(sbx.id, (this.activeExecs.get(sbx.id) ?? 0) + 1);
    try {
      const active = sbx.status === "paused" ? await this.resumeSandbox(sbx.id) : sbx;
      this.store.sandboxes.touch(active.id);
      const provider = this.resolveProvider(active.provider);
      if (!provider.fsOperation) {
        throw new Error(
          `Runtime provider "${provider.kind}" does not support remote filesystem operations`,
        );
      }
      return await provider.fsOperation(toSandboxHandle(active), { kind, params });
    } finally {
      const next = (this.activeExecs.get(sbx.id) ?? 1) - 1;
      if (next <= 0) this.activeExecs.delete(sbx.id);
      else this.activeExecs.set(sbx.id, next);
    }
  }

  /** Try to claim a pre-warmed sandbox slot in milliseconds. */
  private async tryClaimWarmPool(
    task: Task,
    env: EnvironmentRecord,
    provider: SandboxProvider,
  ): Promise<SandboxRecord | null> {
    if (env.spec.lifecycle.mode !== "warm-pool") return null;
    if (task.repoId) return null; // Repo worktrees require their pre-created worktree path
    if (
      !task.definition.tools.includes("_write") &&
      !task.definition.tools.includes("_edit")
    ) {
      return null; // Read-only agents require kernel-enforced /work:ro mount
    }
    const vaultIds = [...new Set(task.definition.vaultIds ?? [])];
    const resolvedCreds = this.settings.resolveVaultCredentials(vaultIds);
    // Custom env vars or proxy-placeholder env vars need container/VM boot-time env flags
    if (
      (task.definition.env && Object.keys(task.definition.env).length > 0) ||
      resolvedCreds.some((c) => c.kind === "env_proxy" || c.kind === "env_direct")
    ) {
      return null;
    }
    const slots = this.warmPools.get(env.id);
    if (!slots || slots.length === 0) return null;
    const expectedBootHash = computeRuntimeBootHash(env.spec);
    while (slots.length > 0) {
      const slot = slots.shift()!;
      if (slot.bootHash !== expectedBootHash || slot.providerKind !== provider.kind) {
        await this.destroyWarmSlot(slot);
        continue;
      }
      if (provider.inspectState) {
        const state = await provider.inspectState({
          sandboxId: slot.sandboxId,
          instanceRef: slot.instanceRef,
          workerId: slot.workerId,
          environmentId: slot.environmentId,
          taskId: `warm:${slot.environmentId}`,
        });
        if (state !== "running") {
          await this.destroyWarmSlot(slot);
          continue;
        }
      }

      const fileCreds = resolvedCreds
        .filter((c) => c.kind === "secret_file" && c.fileName)
        .map((c) => ({ fileName: c.fileName!, content: c.value }));
      try {
        if (fileCreds.length > 0 && provider.syncSecretFiles) {
          await provider.syncSecretFiles(slot.sandboxId, fileCreds);
        }
      } catch {
        await this.destroyWarmSlot(slot);
        continue;
      }

      this.store.db
        .prepare("UPDATE tasks SET workspace_path = ?, updated_at = ? WHERE id = ?")
        .run(slot.workspacePath, nowIso(), task.id);
      task.workspacePath = slot.workspacePath;

      this.egressProxy.registerSandbox({
        sandboxId: slot.sandboxId,
        taskId: task.id,
        network: env.spec.network,
        proxyCredentials: [],
        fixedToken: slot.proxyToken,
      });

      const sbx = this.store.sandboxes.create({
        id: slot.sandboxId,
        taskId: task.id,
        environmentId: env.id,
        provider: provider.kind,
        workerId: slot.workerId,
        instanceRef: slot.instanceRef,
        status: "running",
        image: slot.image,
        workspacePath: slot.workspacePath,
        vaultIds,
      });
      this.store.sandboxes.update(sbx.id, { capabilities: slot.capabilities });
      this.events.emit({
        scope: task.id,
        kind: "runtime",
        summary: `Claimed pre-warmed sandbox ${sbx.id} (${env.id} · ${provider.displayName}) in <10ms`,
        payload: { sandboxId: sbx.id, environmentId: env.id, warmPool: true },
      });
      void this.replenishWarmPools().catch(() => {});
      return this.store.sandboxes.get(sbx.id)!;
    }
    return null;
  }

  /** Maintain pre-warmed slots for environments configured with lifecycle.mode = warm-pool. */
  async replenishWarmPools(): Promise<number> {
    if (this.replenishing) return this.replenishing;
    this.replenishing = this.replenishWarmPoolsInner().finally(() => {
      this.replenishing = null;
    });
    return this.replenishing;
  }

  private async replenishWarmPoolsInner(): Promise<number> {
    if (!this.started) return 0;
    let created = 0;
    const envs = this.store.environments.list();
    const envById = new Map(envs.map((e) => [e.id, e]));

    // Evict warm pools belonging to deleted, non-warm-pool, or non-warm-pool-capable environments
    for (const [envId] of [...this.warmPools.entries()]) {
      const env = envById.get(envId);
      const provider = env ? this.providers.get(env.spec.kind) : undefined;
      if (
        !env ||
        !provider?.capabilities.supportsWarmPool ||
        env.spec.lifecycle.mode !== "warm-pool" ||
        env.buildStatus !== "ready"
      ) {
        await this.evictWarmPoolForEnv(envId);
      }
    }

    for (const env of envs) {
      if (!this.started) break;
      const provider = this.providers.get(env.spec.kind);
      if (
        !provider?.capabilities.supportsWarmPool ||
        !this.providers.getCachedHealth(provider.kind).available ||
        env.spec.lifecycle.mode !== "warm-pool" ||
        env.buildStatus !== "ready"
      ) {
        continue;
      }
      const target = Math.min(10, Math.max(0, env.spec.lifecycle.warmPoolSize ?? 1));
      const slots = this.warmPools.get(env.id) ?? [];
      this.warmPools.set(env.id, slots);

      const bootHash = computeRuntimeBootHash(env.spec);
      for (let i = slots.length - 1; i >= 0; i--) {
        if (slots[i]!.bootHash !== bootHash || slots[i]!.providerKind !== provider.kind) {
          const [stale] = slots.splice(i, 1);
          if (stale) await this.destroyWarmSlot(stale);
        }
      }
      while (slots.length > target) {
        const extra = slots.pop();
        if (extra) await this.destroyWarmSlot(extra);
      }
      if (target === 0) continue;

      while (slots.length < target && this.started) {
        const sbxId = newId("sbx");
        const workspacePath = this.paths.workspace(`warm_${sbxId}`);
        mkdirSync(workspacePath, { recursive: true });
        const proxyToken = randomBytes(20).toString("hex");
        try {
          const res = await provider.provision({
            sandboxId: sbxId,
            taskId: `warm:${env.id}`,
            environment: env,
            workspacePath,
            envVars: { ...(env.spec.env ?? {}), OSA_ENV_ID: env.id },
            secretFiles: [],
            proxyUrl: this.proxyUrlForProvider(provider, sbxId, proxyToken),
            caCertPath: this.egressProxy.caCertPath,
            isWarmPool: true,
          });
          const slot: WarmPoolSlot = {
            sandboxId: sbxId,
            environmentId: env.id,
            providerKind: provider.kind,
            instanceRef: res.instanceRef,
            workerId: res.workerId ?? null,
            workspacePath,
            image: res.image,
            bootHash,
            capabilities: res.capabilities,
            proxyToken,
          };
          if (!this.started || this.warmPools.get(env.id) !== slots) {
            await this.destroyWarmSlot(slot);
            break;
          }
          slots.push(slot);
          created += 1;
        } catch {
          try {
            rmSync(workspacePath, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
          break;
        }
      }
    }
    return created;
  }

  /** Run a command directly in a sandbox (used by Agent shell, diagnostics, & UI exec). */
  async execInSandbox(
    sbx: SandboxRecord,
    input: {
      command: string;
      cwd?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      onData?: (chunk: Buffer) => void;
    },
  ): Promise<{ exitCode: number | null; output: string; timedOut: boolean }> {
    this.activeExecs.set(sbx.id, (this.activeExecs.get(sbx.id) ?? 0) + 1);
    try {
      const provider = this.resolveProvider(sbx.provider);
      let active =
        sbx.status === "paused" ? await this.resumeSandbox(sbx.id) : sbx;
      if (provider.inspectState && active.instanceRef) {
        const liveState = await provider.inspectState(toSandboxHandle(active));
        if (
          (liveState === "paused" || liveState === "stopped") &&
          provider.capabilities.supportsPauseResume
        ) {
          active = await this.resumeSandbox(active.id);
        }
      }
      this.store.sandboxes.touch(active.id);
      if (!active.instanceRef) {
        throw new Error(`Sandbox ${active.id} has no running instance`);
      }

      let logPath: string | undefined;
      if (provider.capabilities.workspaceTransport === "host-shared") {
        const sbxDir = this.paths.sandboxDir(active.id);
        mkdirSync(sbxDir, { recursive: true });
        logPath = join(sbxDir, `exec-${newId("ex")}.log`);
      }
      const result = await provider.exec({
        handle: toSandboxHandle(active),
        command: input.command,
        cwd: input.cwd ?? "/work",
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        onData: input.onData,
        logPath,
      });
      this.store.sandboxes.touch(active.id);
      return result;
    } finally {
      const next = (this.activeExecs.get(sbx.id) ?? 1) - 1;
      if (next <= 0) this.activeExecs.delete(sbx.id);
      else this.activeExecs.set(sbx.id, next);
    }
  }

  /**
   * Wrap a fallback ShellExecutor so Tasks bound to an Environment automatically
   * execute inside their isolated Sandbox, while legacy Tasks keep their existing backend.
   */
  wrapShellExecutor(fallback: ShellExecutor): ShellExecutor {
    return {
      exec: async (request: ShellExecRequest): Promise<ShellExecResult> => {
        const task = this.store.tasks.get(request.taskId);
        if (!task?.definition.environmentId) {
          return fallback.exec(request);
        }
        const sbx = await this.ensureTaskSandbox(task);
        if (!sbx) return fallback.exec(request);
        let containerCwd = "/work";
        if (request.cwd && task.workspacePath) {
          const rel = relative(resolve(task.workspacePath), resolve(request.cwd));
          if (
            rel &&
            rel !== "." &&
            rel !== ".." &&
            !rel.startsWith(`..${sep}`) &&
            !isAbsolute(rel)
          ) {
            containerCwd = `/work/${rel.split(sep).join("/")}`;
          }
        }
        const res = await this.execInSandbox(sbx, {
          command: request.command,
          cwd: containerCwd,
          timeoutMs: request.timeoutMs,
          signal: request.signal,
          onData: request.onData,
        });
        if (request.source === "cli" && res.timedOut) {
          throw new Error(`timeout:${request.timeoutMs ?? ""}`);
        }
        if (request.source === "cli" && request.signal?.aborted) {
          throw new Error("aborted");
        }
        return { exitCode: res.exitCode, timedOut: res.timedOut };
      },
    };
  }

  /** Prompt context describing the verified runtime environment & CLIs for an Agent. */
  runtimePromptForTask(task: Task): string {
    const envId = task.definition.environmentId;
    if (!envId) return "";
    const env = this.store.environments.get(envId);
    if (!env) return "";
    const sbx = this.store.sandboxes.findByTask(task.id);
    const provider = this.providers.get(env.spec.kind);
    const creds = this.settings.resolveVaultCredentials(task.definition.vaultIds ?? []);
    const readOnlyWorkspace =
      !task.definition.tools.includes("_write") &&
      !task.definition.tools.includes("_edit") &&
      provider?.capabilities.supportsReadOnlyMount !== false;
    return formatRuntimeCapabilitiesPrompt({
      environmentName: env.name,
      environmentId: env.id,
      providerKind: env.spec.kind,
      providerName: provider?.displayName,
      isolationLevel: provider?.capabilities.isolationLevel,
      networkPolicy: env.spec.network.policy,
      allowDomains: env.spec.network.allowDomains,
      readOnlyWorkspace,
      isRemote: provider?.capabilities.workspaceTransport === "remote-rpc",
      probes: sbx?.capabilities ?? [],
      proxyEnvVars: creds
        .filter((c) => c.kind === "env_proxy" && c.envVar)
        .map((c) => c.envVar!),
      secretFiles: creds
        .filter((c) => c.kind === "secret_file" && c.fileName)
        .map((c) => c.fileName!),
    });
  }

  /**
   * Startup Reconciliation (Zero-Downtime Control Plane Restart):
   * Loops across ALL registered providers that support reconciliation (Docker, K8s, MicroVM):
   * - Re-attaches live instances for still-open Tasks
   * - Re-registers EgressProxy rules for surviving sandboxes
   * - Destroys orphan instances for terminal or unknown Tasks
   */
  async reconcileOnStartup(): Promise<{
    reattached: number;
    cleaned: number;
  }> {
    let reattached = 0;
    let cleaned = 0;

    for (const provider of this.providers.list()) {
      if (
        !provider.capabilities.supportsReconcile ||
        !provider.listManagedInstances ||
        !this.providers.getCachedHealth(provider.kind).available
      ) {
        continue;
      }
      const managed = await provider.listManagedInstances().catch(() => []);
      for (const inst of managed) {
        const task = this.store.tasks.get(inst.taskId);
        const sbx = this.store.sandboxes.get(inst.sandboxId);
        const env = sbx ? this.store.environments.get(sbx.environmentId) : null;
        const isPersistentSurviving =
          !!task &&
          !!sbx &&
          env?.spec.lifecycle.mode === "persistent" &&
          (inst.state === "running" || inst.state === "paused" || inst.state === "stopped");

        if (
          !task ||
          !sbx ||
          (this.store.tasks.isTerminal(task.status) && !isPersistentSurviving)
        ) {
          await provider
            .destroy({
              sandboxId: inst.sandboxId,
              instanceRef: inst.instanceRef,
              workerId: inst.workerId,
              environmentId: inst.environmentId,
              taskId: inst.taskId,
            })
            .catch(() => {});
          if (sbx) {
            this.store.sandboxes.update(sbx.id, {
              status: "destroyed",
              instanceRef: null,
            });
          }
          cleaned += 1;
          continue;
        }
        if (
          env &&
          (inst.state === "running" || inst.state === "paused" || inst.state === "stopped")
        ) {
          const creds = this.settings
            .resolveVaultCredentials(sbx.vaultIds)
            .filter((cr) => cr.kind === "env_proxy");
          this.egressProxy.registerSandbox({
            sandboxId: sbx.id,
            taskId: task.id,
            network: env.spec.network,
            proxyCredentials: creds,
          });
          this.store.sandboxes.update(sbx.id, {
            status: inst.state === "running" ? "running" : "paused",
            instanceRef: inst.instanceRef,
          });
          reattached += 1;
        }
      }
    }

    if (reattached > 0 || cleaned > 0) {
      this.events.emit({
        scope: "system",
        kind: "runtime",
        summary: `Runtime reconcile: reattached ${reattached} live sandbox(es), cleaned ${cleaned} orphan(s)`,
      });
    }
    return { reattached, cleaned };
  }

  /** Periodic HA maintenance: reap expired remote leases, pause idle sandboxes, heal dead ones. */
  async maintenanceTick(): Promise<{
    reaped: number;
    paused: number;
    healed: number;
  }> {
    if (this.maintenanceInFlight) return this.maintenanceInFlight;
    this.maintenanceInFlight = this.maintenanceTickInner().finally(() => {
      this.maintenanceInFlight = null;
    });
    return this.maintenanceInFlight;
  }

  private async maintenanceTickInner(): Promise<{
    reaped: number;
    paused: number;
    healed: number;
  }> {
    const { expiredItems } = this.workQueue.reapExpiredLeases();
    await this.replenishWarmPools().catch(() => {});
    let paused = 0;
    let healed = 0;
    const now = Date.now();

    for (const sbx of this.store.sandboxes.listLive()) {
      if ((this.activeExecs.get(sbx.id) ?? 0) > 0) continue;
      const env = this.store.environments.get(sbx.environmentId);
      const task = this.store.tasks.get(sbx.taskId);
      const provider = this.providers.get(sbx.provider);

      if (!task || this.store.tasks.isTerminal(task.status)) {
        if (
          env?.spec.lifecycle.mode === "persistent" &&
          provider?.capabilities.supportsPauseResume
        ) {
          if (sbx.status === "running") {
            const graceSec = Math.max(60, env.spec.lifecycle.idlePauseSec ?? 300);
            if (now - Date.parse(sbx.lastActiveAt) > graceSec * 1000) {
              await this.pauseSandbox(sbx.id).catch(() => {});
              paused += 1;
            }
          }
          continue;
        }
        await this.onTaskSettled(sbx.taskId).catch(() => {});
        continue;
      }
      if (!env || !provider) continue;

      // Auto-heal crashed instances for active tasks (works for Docker, K8s, MicroVM, etc.)
      if (
        sbx.status === "running" &&
        sbx.instanceRef &&
        provider.inspectState &&
        this.providers.getCachedHealth(provider.kind).available
      ) {
        const state = await provider.inspectState(toSandboxHandle(sbx));
        if (state !== "running" && state !== "paused") {
          try {
            await this.recreateSandbox(sbx, task, env, `unexpected exit (state=${state})`);
            healed += 1;
            continue;
          } catch {
            /* limit reached; status already marked failed */
          }
        }
      }

      // Idle pause for waiting tasks to conserve compute
      const idlePauseSec = env.spec.lifecycle.idlePauseSec ?? 300;
      if (
        sbx.status === "running" &&
        task.status === "waiting" &&
        idlePauseSec > 0 &&
        provider.capabilities.supportsPauseResume &&
        now - Date.parse(sbx.lastActiveAt) > idlePauseSec * 1000
      ) {
        await this.pauseSandbox(sbx.id).catch(() => {});
        paused += 1;
      }
    }

    return { reaped: expiredItems, paused, healed };
  }
}
