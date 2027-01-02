import { spawn, type ChildProcess } from "node:child_process";
import type { AppConfig } from "../../config.js";
import type { FacadeFactory } from "../../session/manager.js";
import { createPizzaFacadeFactory } from "../../session/pizza-agent.js";
import { scrubEnv } from "../runner.js";
import {
  BackendSelectionError,
  type BackendFactory,
  type BackendReport,
  type ExecutionBackend,
  type ShellExecRequest,
  type ShellExecResult,
  type ShellExecutor,
} from "./types.js";

export type InProcessFacadeDeps = Omit<
  Parameters<typeof createPizzaFacadeFactory>[0],
  "shell"
> & {
  shellOverride?: ShellExecutor;
};

/**
 * Today's process: Pizza sessions stay in this Node process.
 * `shell()` keeps the two host spawns apart. `facadeFactory()` passes it to
 * Pizza as `source: "cli"`; App passes the same executor to CommandRunner
 * as `source: "operation"`.
 */
export class InProcessBackend implements ExecutionBackend {
  readonly id = "inprocess";
  private facadeDeps?: InProcessFacadeDeps;
  private readonly scopes = new Map<string, Set<AbortController>>();
  private readonly executor: ShellExecutor = {
    exec: (request) => this.run(request),
  };

  async preflight(options: { required: boolean }): Promise<BackendReport> {
    const report = this.inspect();
    if (options.required && !report.available) {
      throw new BackendSelectionError(report);
    }
    return report;
  }

  // cli keeps Pizza's host env; operation keeps scrubEnv() and /bin/sh.
  shell(): ShellExecutor {
    return this.executor;
  }

  /** Session deps are built by App after the registry returns this backend. */
  bindFacadeDeps(deps: InProcessFacadeDeps): void {
    this.facadeDeps = deps;
  }

  facadeFactory(): FacadeFactory {
    if (!this.facadeDeps) {
      throw new Error("In-process backend is missing session dependencies");
    }
    return createPizzaFacadeFactory({
      ...this.facadeDeps,
      shell: this.facadeDeps.shellOverride ?? this.shell(),
    });
  }

  async killScope(taskId: string, reason: string): Promise<void> {
    const group = this.scopes.get(taskId);
    if (!group) return;
    for (const controller of group) controller.abort(reason);
    this.scopes.delete(taskId);
  }

  async close(): Promise<void> {
    for (const taskId of [...this.scopes.keys()]) {
      await this.killScope(taskId, "close");
    }
  }

  private inspect(): BackendReport {
    return {
      id: this.id,
      available: true,
      reasons: [],
      details: {
        version: "n/a",
        cgroup: "off",
        platform: process.platform,
      },
    };
  }

  private run(request: ShellExecRequest): Promise<ShellExecResult> {
    switch (request.source) {
      case "cli":
        return this.execCli(request);
      case "operation":
        return this.execOperation(request);
      default: {
        const unknown: never = request.source;
        throw new Error(`Unknown shell source ${String(unknown)}`);
      }
    }
  }

  private async execCli(request: ShellExecRequest): Promise<ShellExecResult> {
    const pizza = await import("@tomsun28/pizza");
    const operations = pizza.createLocalBashOperations();
    const scope = this.track(request.taskId);
    try {
      // No env: Pizza's local backend expands getShellEnv() and path shims,
      // the same path a session uses when shell options are omitted.
      return await operations.exec(request.command, request.cwd, {
        onData: request.onData,
        signal: linkSignal(request.signal, scope.signal),
        timeout: request.timeoutMs,
      });
    } finally {
      this.untrack(request.taskId, scope);
    }
  }

  private execOperation(request: ShellExecRequest): Promise<ShellExecResult> {
    const scope = this.track(request.taskId);
    const signal = linkSignal(request.signal, scope.signal);
    let child: ChildProcess;
    try {
      child = spawn("/bin/sh", ["-c", request.command], {
        cwd: request.cwd,
        detached: true,
        env: scrubEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      this.untrack(request.taskId, scope);
      return Promise.reject(error);
    }
    if (typeof child.pid === "number") request.onSpawn?.(child.pid);

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      let grace: NodeJS.Timeout | undefined;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      const kill = () => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already exited */
          }
        }
      };
      const onAbort = () => kill();
      const finish = (done: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (grace) clearTimeout(grace);
        signal.removeEventListener("abort", onAbort);
        this.untrack(request.taskId, scope);
        child.stdout?.destroy();
        child.stderr?.destroy();
        done();
      };
      // `close` waits until every stdio copy is gone. A detached command that
      // writes nothing (sleep) can exit on macOS while those pipes stay open,
      // so settle on `exit` and only briefly wait for the last chunks.
      const succeed = () =>
        finish(() =>
          resolve({ exitCode, signal: exitSignal, timedOut }),
        );
      const armGrace = () => {
        if (grace) clearTimeout(grace);
        grace = setTimeout(succeed, 100);
      };
      child.stdout?.on("data", (chunk: Buffer) => request.onData(chunk));
      child.stderr?.on("data", (chunk: Buffer) => request.onData(chunk));
      // A missing cwd emits error and then close. The log line has to land
      // before close, and the exit code (including Node's -2) stays on close.
      child.once("error", (error) => {
        try {
          request.onData(Buffer.from(`${error}\n`));
        } catch {
          /* the caller records output; close still reports the exit */
        }
        if (exitCode === null) exitCode = 1;
        armGrace();
      });
      child.once("exit", (code, exitSig) => {
        exitCode = code;
        exitSignal = exitSig;
        armGrace();
      });
      child.once("close", (code, closeSignal) => {
        exitCode = code;
        exitSignal = closeSignal;
        succeed();
      });
      if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          kill();
        }, request.timeoutMs);
      }
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort);
    });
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

function linkSignal(outer: AbortSignal | undefined, scope: AbortSignal): AbortSignal {
  if (!outer) return scope;
  return AbortSignal.any([outer, scope]);
}

export const inProcessBackendFactory: BackendFactory = {
  id: "inprocess",
  create(config: AppConfig) {
    // Later backends read their own keys from config. This one does not:
    // shell timeouts arrive on the request, and an omitted cli timeout stays
    // Pizza's default rather than execution.exec_timeout_sec.
    void config;
    return new InProcessBackend();
  },
};
