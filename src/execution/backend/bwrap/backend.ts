import { realpathSync, mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../../../config.js";
import type { FacadeFactory } from "../../../session/manager.js";
import { createPizzaFacadeFactory } from "../../../session/pizza-agent.js";
import { ModelProxy } from "../egress.js";
import { AgentSession } from "./rpc-host.js";
import type { InProcessFacadeDeps } from "../inprocess.js";
import {
  BackendSelectionError,
  SandboxStartError,
  type BackendFactory,
  type BackendReport,
  type ExecutionBackend,
  type ShellExecRequest,
  type ShellExecResult,
  type ShellExecutor,
} from "../types.js";
import { BWRAP_SPAWN_ENV, buildBwrapArgv } from "./args.js";
import {
  defaultBwrapRuntime,
  inspectBwrap,
  type BwrapRuntime,
} from "./capabilities.js";
import {
  discoverCgroup,
  ensureTaskCgroup,
  killCgroup,
  limitsFrom,
  sanitizeTaskId,
  systemdHelperEnv,
  type CgroupPlacement,
  type SubtreePlacement,
  type SystemdPlacement,
} from "./cgroup.js";
import {
  EXEC_WITH_STATUS,
  MOVE_AND_EXEC,
  runSandboxed,
} from "./spawn.js";

export interface ResolvedBwrap {
  path: string;
  minVersion: string;
  runner: "shell" | "session";
  cgroup: boolean;
  memoryMax: string;
  cpuQuotaPercent: number;
  pidsMax: number;
  network: "deny";
  /** Milliseconds to wait for the Phase 2 child's hello. Default 10s. */
  helloTimeoutMs?: number;
  /** Milliseconds after session.abort before cgroup.kill. Default 2s. */
  abortGraceMs?: number;
}

/** Defaults apply when `execution.bwrap` is omitted. Only this backend reads them. */
export function resolveBwrapConfig(config: AppConfig): ResolvedBwrap {
  const raw = config.execution.bwrap;
  return {
    path: raw?.path ?? "/usr/bin/bwrap",
    minVersion: raw?.min_version ?? "0.12.0",
    runner: raw?.runner ?? "shell",
    cgroup: raw?.cgroup ?? false,
    memoryMax: raw?.memory_max ?? "512M",
    cpuQuotaPercent: raw?.cpu_quota_percent ?? 50,
    pidsMax: raw?.pids_max ?? 128,
    network: "deny",
    helloTimeoutMs: (raw?.hello_timeout_sec ?? 10) * 1000,
    abortGraceMs: 2_000,
  };
}

/**
 * bubblewrap backend. `runner: shell` sandboxes each command and keeps Pizza
 * in this process. `runner: session` moves Agent Pizza into a long-lived
 * child. Router and Watchdog stay in-process either way.
 */
export class BwrapBackend implements ExecutionBackend {
  readonly id = "bwrap";
  private readonly runtime: BwrapRuntime;
  private facadeDeps?: InProcessFacadeDeps;
  private lastReport?: BackendReport;
  private placement: CgroupPlacement | null = null;
  private readonly taskDirs = new Map<string, string>();
  private readonly systemdScopes = new Map<string, Set<string>>();
  private readonly scopes = new Map<string, Set<AbortController>>();
  private readonly agents = new Map<string, AgentSession>();
  private proxy?: ModelProxy;
  private scopeSeq = 0;
  private readonly executor: ShellExecutor = {
    exec: (request) => this.execute(request),
  };

  constructor(
    private readonly options: ResolvedBwrap,
    runtime?: Partial<BwrapRuntime>,
  ) {
    this.runtime = { ...defaultBwrapRuntime(), ...runtime };
  }

  async preflight(options: { required: boolean }): Promise<BackendReport> {
    const inspected = await inspectBwrap({
      options: this.options,
      runtime: this.runtime,
    });
    this.lastReport = inspected.report;
    this.placement = inspected.placement;
    if (options.required && !inspected.report.available) {
      throw new BackendSelectionError(inspected.report);
    }
    return inspected.report;
  }

  shell(): ShellExecutor {
    return this.executor;
  }

  bindFacadeDeps(deps: InProcessFacadeDeps): void {
    this.facadeDeps = deps;
  }

  facadeFactory(): FacadeFactory {
    if (!this.facadeDeps) {
      throw new Error("bwrap backend is missing session dependencies");
    }
    const hostFactory = createPizzaFacadeFactory({
      ...this.facadeDeps,
      shell: this.facadeDeps.shellOverride ?? this.shell(),
    });
    return async (input) => {
      const task = this.facadeDeps?.store.tasks.get(input.session.owner);
      if (
        task?.definition.environmentId ||
        sessionStaysInProcess(input.session.owner, this.options.runner)
      ) {
        return hostFactory(input);
      }
      return this.openAgent(input);
    };
  }

  private async openAgent(input: {
    session: Parameters<FacadeFactory>[0]["session"];
    cwd?: string;
    systemPrompt?: string;
    model?: string;
  }) {
    if (!this.facadeDeps) {
      throw new Error("bwrap backend is missing session dependencies");
    }
    if (this.lastReport && !this.lastReport.available) {
      throw new BackendSelectionError(this.lastReport);
    }
    const proxy = await this.ensureProxy();
    const taskId = input.session.owner;
    const existing = this.agents.get(taskId);
    if (existing?.alive()) return existing.handle;
    const agent = new AgentSession({
      session: input.session,
      cwd: input.cwd,
      systemPrompt: input.systemPrompt,
      modelName: input.model,
      deps: this.facadeDeps,
      bwrapPath: this.options.path,
      helloTimeoutMs: this.options.helloTimeoutMs ?? 10_000,
      abortGraceMs: this.options.abortGraceMs ?? 2_000,
      runtime: this.runtime,
      ensurePlacement: (id) => this.ensurePlacement(id),
      onTaskCgroup: (id, dir) => {
        this.taskDirs.set(id, dir);
      },
      proxy,
      recordScope: (scope) => {
        const scopes = this.systemdScopes.get(taskId) ?? new Set<string>();
        scopes.add(scope);
        this.systemdScopes.set(taskId, scopes);
      },
      killScopeUnit: (scope) => this.killSystemdScope(scope),
    });
    this.agents.set(taskId, agent);
    try {
      await agent.start();
    } catch (error) {
      this.agents.delete(taskId);
      throw error;
    }
    return agent.handle;
  }

  private async ensureProxy(): Promise<ModelProxy> {
    if (this.proxy) return this.proxy;
    if (!this.facadeDeps) throw new Error("bwrap backend is missing session dependencies");
    this.proxy = await ModelProxy.start(join(this.facadeDeps.paths.root, "run", "proxy-tls"));
    return this.proxy;
  }

  /** Resident task cgroup, once a command has created it. Null when cgroup is off. */
  taskCgroup(taskId: string): string | null {
    return this.taskDirs.get(taskId) ?? null;
  }

  async killScope(taskId: string, reason: string): Promise<void> {
    const agent = this.agents.get(taskId);
    if (agent) await agent.shutdown(reason);
    const dir = this.taskDirs.get(taskId);
    if (dir) killCgroup(dir);
    for (const scope of this.systemdScopes.get(taskId) ?? []) {
      this.killSystemdScope(scope);
    }
    const group = this.scopes.get(taskId);
    if (!group) return;
    for (const controller of group) controller.abort(reason);
    this.scopes.delete(taskId);
  }

  async close(): Promise<void> {
    const taskIds = new Set<string>([
      ...this.scopes.keys(),
      ...this.taskDirs.keys(),
      ...this.systemdScopes.keys(),
      ...this.agents.keys(),
    ]);
    for (const taskId of taskIds) await this.killScope(taskId, "close");
    for (const agent of this.agents.values()) await agent.handle.close();
    this.agents.clear();
    if (this.proxy) await this.proxy.close();
    this.proxy = undefined;
    for (const dir of this.taskDirs.values()) {
      try {
        rmdirSync(dir);
      } catch {
        /* still busy, or already removed */
      }
    }
    this.taskDirs.clear();
  }

  private async execute(request: ShellExecRequest): Promise<ShellExecResult> {
    if (this.lastReport && !this.lastReport.available) {
      throw new BackendSelectionError(this.lastReport);
    }
    const scope = this.track(request.taskId);
    const signal = linkSignal(request.signal, scope.signal);
    try {
      const result = await this.launch(request, signal);
      if (request.source === "cli" && result.timedOut) {
        throw new Error(`timeout:${request.timeoutMs ?? ""}`);
      }
      if (
        request.source === "cli" &&
        (request.signal?.aborted || scope.signal.aborted)
      ) {
        throw new Error("aborted");
      }
      return result;
    } finally {
      this.untrack(request.taskId, scope);
    }
  }

  private async launch(
    request: ShellExecRequest,
    signal: AbortSignal,
  ): Promise<ShellExecResult> {
    let workspace: string;
    try {
      workspace = realpathSync(request.cwd);
    } catch (error) {
      throw new SandboxStartError(
        request.taskId,
        `workspace is not available: ${request.cwd}`,
        { cause: error },
      );
    }
    const argv = buildBwrapArgv({
      bwrapPath: this.options.path,
      workspace,
      source: request.source,
      command: request.command,
    });
    const placement = await this.ensurePlacement(request.taskId);
    if (placement.kind === "subtree") {
      return this.launchSubtree(request, signal, argv, placement);
    }
    if (placement.kind === "systemd") {
      return this.launchSystemd(request, signal, argv, placement);
    }
    return runSandboxed({
      request,
      file: argv[0]!,
      args: argv.slice(1),
      env: { ...BWRAP_SPAWN_ENV },
      spawnImpl: this.runtime.spawn,
      signal,
      useStatusFd: true,
      onKill: () => {
        /* no task cgroup; the child signal is the kill switch */
      },
    });
  }

  private launchSubtree(
    request: ShellExecRequest,
    signal: AbortSignal,
    argv: string[],
    placement: SubtreePlacement,
  ): Promise<ShellExecResult> {
    let taskDir: string;
    try {
      taskDir = ensureTaskCgroup(placement, request.taskId);
    } catch (error) {
      return Promise.reject(
        new SandboxStartError(
          request.taskId,
          `cgroup setup failed: ${(error as Error).message}`,
          { cause: error },
        ),
      );
    }
    this.taskDirs.set(request.taskId, taskDir);
    return runSandboxed({
      request,
      file: "/bin/sh",
      args: ["-c", MOVE_AND_EXEC, taskDir, ...argv],
      env: { ...BWRAP_SPAWN_ENV },
      spawnImpl: this.runtime.spawn,
      signal,
      useStatusFd: true,
      onKill: () => killCgroup(taskDir),
    });
  }

  private async launchSystemd(
    request: ShellExecRequest,
    signal: AbortSignal,
    argv: string[],
    placement: SystemdPlacement,
  ): Promise<ShellExecResult> {
    const statusDir = mkdtempSync(join(tmpdir(), "osa-bwrap-status-"));
    const safe = sanitizeTaskId(request.taskId);
    const scope = `opensuperagent-${safe}-${process.pid}-${this.scopeSeq += 1}.scope`;
    const slice = `opensuperagent-${safe}.slice`;
    const scopes = this.systemdScopes.get(request.taskId) ?? new Set<string>();
    scopes.add(scope);
    this.systemdScopes.set(request.taskId, scopes);
    try {
      return await runSandboxed({
        request,
        file: "systemd-run",
        args: [
          "--user",
          "--scope",
          "--collect",
          "--pipe",
          "--quiet",
          `--unit=${scope}`,
          `--slice=${slice}`,
          "-p",
          `MemoryMax=${placement.limits.memoryMaxSystemd}`,
          "-p",
          `CPUQuota=${placement.limits.cpuQuotaSystemd}`,
          "-p",
          `TasksMax=${placement.limits.pidsMax}`,
          "--",
          "/bin/sh",
          "-c",
          EXEC_WITH_STATUS,
          join(statusDir, "status"),
          ...argv,
        ],
        env: systemdHelperEnv(),
        spawnImpl: this.runtime.spawn,
        signal,
        useStatusFd: false,
        statusPath: join(statusDir, "status"),
        onKill: () => this.killSystemdScope(scope),
      });
    } finally {
      scopes.delete(scope);
      if (scopes.size === 0) this.systemdScopes.delete(request.taskId);
      rmSync(statusDir, { recursive: true, force: true });
    }
  }

  private async ensurePlacement(
    taskId: string,
  ): Promise<CgroupPlacement> {
    if (!this.options.cgroup) return { kind: "off" };
    if (this.placement && this.placement.kind !== "off") return this.placement;
    let limits;
    try {
      limits = limitsFrom(this.options);
    } catch (error) {
      throw new SandboxStartError(taskId, (error as Error).message, {
        cause: error,
      });
    }
    const found = await discoverCgroup({
      spawn: this.runtime.spawn,
      limits,
    });
    if (!found.ok) throw new SandboxStartError(taskId, found.reason);
    this.placement = found.placement;
    return found.placement;
  }

  private killSystemdScope(scope: string): void {
    try {
      const child = this.runtime.spawn(
        "systemctl",
        [
          "--user",
          "kill",
          scope,
          "--kill-whom=all",
          "--signal=SIGKILL",
        ],
        { env: systemdHelperEnv(), stdio: "ignore", detached: true },
      );
      child.unref();
    } catch {
      /* the scope is already gone */
    }
  }

  private track(taskId: string): AbortController {
    const controller = new AbortController();
    const group = this.scopes.get(taskId) ?? new Set<AbortController>();
    group.add(controller);
    this.scopes.set(taskId, group);
    return controller;
  }

  private untrack(taskId: string, controller: AbortController): void {
    const group = this.scopes.get(taskId);
    if (!group) return;
    group.delete(controller);
    if (group.size === 0) this.scopes.delete(taskId);
  }
}

/** Router and Watchdog stay in this process. Only an Agent uses the session child. */
export function sessionStaysInProcess(
  owner: string,
  runner: "shell" | "session",
): boolean {
  return runner !== "session" || owner === "router" || owner === "watchdog";
}

function linkSignal(
  outer: AbortSignal | undefined,
  scope: AbortSignal,
): AbortSignal {
  if (!outer) return scope;
  return AbortSignal.any([outer, scope]);
}

export const bwrapBackendFactory: BackendFactory = {
  id: "bwrap",
  create(config: AppConfig) {
    return new BwrapBackend(resolveBwrapConfig(config));
  },
};
