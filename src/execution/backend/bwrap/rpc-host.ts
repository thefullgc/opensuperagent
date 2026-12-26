import { z } from "zod";
import { mcpCommand } from "../../../worker/mcp-command.js";
import { type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join, sep } from "node:path";
import type { SessionRow } from "../../../types.js";
import type { SessionFacadeHandle } from "../../../session/manager.js";
import { validateWorkerTools } from "../../../worker/definition.js";
import type { InProcessFacadeDeps } from "../inprocess.js";
import { ModelProxy } from "../egress.js";
import {
  PROTOCOL_VERSION,
  ProtocolError,
  RpcCode,
  buildPromptModel,
  parseFinished,
  parseHello,
  parseJournal,
  parseSubmitResult,
  payloadHasSecret,
  type FinishedParams,
  type JournalParams,
  type PromptModel,
  type SubmitResultParams,
} from "../protocol.js";
import { SandboxStartError } from "../types.js";
import {
  buildSessionArgv,
  guestCommand,
  runtimeRoBinds,
  SESSION_SPAWN_ENV,
} from "./session-args.js";
import { RpcLink } from "./rpc-link.js";
import type { BwrapRuntime } from "./capabilities.js";
import {
  ensureTaskCgroup,
  killCgroup,
  sanitizeTaskId,
  systemdHelperEnv,
  type CgroupPlacement,
} from "./cgroup.js";
import { MOVE_AND_EXEC, OUTPUT_FORWARD_LIMIT } from "./spawn.js";

const appRequest = z.object({
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  params: z.discriminatedUnion("action", [
    z.object({action:z.literal("list"),server:z.string().optional()}),
    z.object({action:z.literal("call"),server:z.string().min(1),tool:z.string().min(1),args:z.record(z.string(),z.unknown())}),
  ]),
});

export interface SessionHostHooks {
  appTool?(request: z.infer<typeof appRequest>, signal: AbortSignal): Promise<unknown>;
  submitResult(params: SubmitResultParams): Promise<unknown> | unknown;
  emitJournal(params: JournalParams): void;
  onFatal(reason: string): void;
  onShellBytes?(total: number): void;
}

interface FinishWaiter {
  resolve: (value: FinishedParams) => void;
  reject: (error: Error) => void;
  settled: boolean;
}

/**
 * Host end of one Worker socket. The child speaks first with `hello`.
 * After `session.abort`, task-state methods for that runId are rejected.
 */
export class SessionServer {
  private server?: Server;
  private link?: RpcLink;
  private helloDone = false;
  private readonly abortedRuns = new Set<string>();
  private readonly helloWaiters: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
    timer?: NodeJS.Timeout;
  }> = [];
  private readonly finished = new Map<string, FinishWaiter>();
  private shellBytes = 0;
  private failed = false;

  constructor(
    readonly taskId: string,
    private readonly hooks: SessionHostHooks,
  ) {}

  listen(sockPath: string): Promise<void> {
    if (existsSync(sockPath)) unlinkSync(sockPath);
    const server = createServer((socket) => {
      if (this.link) {
        socket.destroy();
        return;
      }
      this.attach(socket);
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => {
        try {
          chmodSync(sockPath, 0o600);
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  waitForHello(timeoutMs: number): Promise<void> {
    if (this.helloDone) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          if (waiter.timer) clearTimeout(waiter.timer);
          resolve();
        },
        reject,
        timer: setTimeout(() => {
          this.failStart(`hello timed out after ${timeoutMs}ms`);
        }, timeoutMs),
      };
      this.helloWaiters.push(waiter);
    });
  }

  private readonly appCalls = new Map<string, AbortController>();

  expectFinish(runId: string): Promise<FinishedParams> {
    return new Promise((resolve, reject) => {
      this.finished.set(runId, { resolve, reject, settled: false });
    });
  }

  cancelFinish(runId: string, error: Error): void {
    const waiter = this.finished.get(runId);
    if (!waiter || waiter.settled) return;
    waiter.settled = true;
    this.finished.delete(runId);
    waiter.reject(error);
  }

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.link?.connected) {
      return Promise.reject(new SandboxStartError(this.taskId, "rpc is not connected"));
    }
    return this.link.request(method, params, timeoutMs);
  }

  markAborted(runId: string): void {
    if (runId) this.abortedRuns.add(runId);
    this.appCalls.get(runId)?.abort();
  }

  wasAborted(runId: string): boolean {
    return this.abortedRuns.has(runId);
  }

  /** Child exited or the handshake failed. Does not open another facade. */
  failStart(reason: string): void {
    if (this.failed) return;
    this.failed = true;
    console.error(`[backend] SANDBOX_START task=${this.taskId} reason=${reason}`);
    const error = new SandboxStartError(this.taskId, reason);
    if (!this.helloDone) this.rejectHello(error);
    this.rejectFinished(error);
    this.hooks.onFatal(reason);
  }

  close(): void {
    for (const call of this.appCalls.values()) call.abort();
    this.link?.close();
    this.link = undefined;
    this.server?.close();
    this.server = undefined;
    this.rejectFinished(new Error("sandbox rpc closed"));
  }

  private attach(socket: Socket): void {
    const link = new RpcLink(
      socket,
      {
        onRequest: (method, params) => this.onRequest(method, params),
        onNotification: (method, params) => this.onNotification(method, params),
        onProtocolError: ({ message }) => {
          this.hooks.onFatal(message);
          if (!this.helloDone) {
            this.rejectHello(new SandboxStartError(this.taskId, message));
          }
          this.rejectFinished(new Error(message));
        },
        onClose: () => {
          if (!this.helloDone) {
            this.rejectHello(
              new SandboxStartError(this.taskId, "child disconnected before hello"),
            );
          }
          this.rejectFinished(new Error("sandbox child disconnected"));
        },
      },
      "h",
    );
    this.link = link;
    link.start();
  }

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    if (!this.helloDone) {
      if (method !== "hello") {
        throw new ProtocolError(RpcCode.protocolMismatch, "expected hello");
      }
      const hello = parseHello(params);
      if (hello.protocol !== PROTOCOL_VERSION) {
        throw new ProtocolError(
          RpcCode.protocolMismatch,
          `protocol version ${hello.protocol} is not ${PROTOCOL_VERSION}`,
        );
      }
      if (hello.taskId !== this.taskId) {
        throw new ProtocolError(RpcCode.protocolMismatch, "hello taskId does not match");
      }
      this.helloDone = true;
      for (const waiter of this.helloWaiters) waiter.resolve();
      this.helloWaiters.length = 0;
      return { protocol: PROTOCOL_VERSION };
    }
    switch (method) {
      case "router.tool":
        throw new ProtocolError(RpcCode.invalidRequest, "worker must not call router.tool");
      case "task.app": {
        const parsed = appRequest.safeParse(params);
        if (!parsed.success || !this.hooks.appTool)
          throw new ProtocolError(RpcCode.invalidParams, "invalid app request");
        const {runId} = parsed.data;
        if (this.abortedRuns.has(runId) || !this.finished.has(runId))
          throw new ProtocolError(RpcCode.cancelled, "run is not active");
        if (this.appCalls.has(runId))
          throw new ProtocolError(RpcCode.invalidRequest, "app request already running");
        const controller = new AbortController();
        this.appCalls.set(runId,controller);
        try { return await this.hooks.appTool(parsed.data,controller.signal); }
        finally { this.appCalls.delete(runId); }
      }
      case "task.submit_result": {
        const submit = parseSubmitResult(params);
        if (this.abortedRuns.has(submit.runId)) {
          throw new ProtocolError(RpcCode.cancelled, "run was aborted");
        }
        return this.hooks.submitResult(submit);
      }
      case "journal.emit": {
        this.hooks.emitJournal(parseJournal(params));
        return { accepted: true };
      }
      case "session.finished": {
        const finished = parseFinished(params);
        if (this.abortedRuns.has(finished.runId)) finished.status = "aborted";
        const waiter = this.finished.get(finished.runId);
        if (waiter && !waiter.settled) {
          waiter.settled = true;
          this.finished.delete(finished.runId);
          waiter.resolve(finished);
        }
        return { accepted: true };
      }
      default:
        throw new ProtocolError(RpcCode.methodNotFound, `unknown method ${method}`);
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== "shell.stdout" && method !== "shell.stderr") return;
    const record = params && typeof params === "object" ? params as Record<string, unknown> : {};
    if (typeof record.data !== "string") return;
    this.shellBytes += Buffer.from(record.data, "base64").length;
    this.hooks.onShellBytes?.(this.shellBytes);
  }

  private rejectHello(error: Error): void {
    for (const waiter of this.helloWaiters.splice(0)) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  private rejectFinished(error: Error): void {
    for (const waiter of this.finished.values()) {
      if (!waiter.settled) {
        waiter.settled = true;
        waiter.reject(error);
      }
    }
    this.finished.clear();
  }
}

export interface WorkerSessionOptions {
  session: SessionRow;
  cwd?: string;
  systemPrompt?: string;
  modelName?: string;
  deps: InProcessFacadeDeps;
  bwrapPath: string;
  helloTimeoutMs: number;
  abortGraceMs: number;
  runtime: BwrapRuntime;
  ensurePlacement: (taskId: string) => Promise<CgroupPlacement>;
  onTaskCgroup: (taskId: string, dir: string) => void;
  proxy: ModelProxy;
  recordScope?: (scope: string) => void;
  killScopeUnit?: (scope: string) => void;
}

/**
 * One long-lived bwrap child for a Worker. Router and Watchdog never construct
 * this. A failed hello throws SandboxStartError and does not open an in-process facade.
 */
export class WorkerSession {
  readonly handle: SessionFacadeHandle;
  private server?: SessionServer;
  private modelServer?: Server;
  private child?: ChildProcess;
  private exited = false;
  private started = false;
  private closed = false;
  private stopping = false;
  private stderr = "";
  private sockDir = "";
  private workspace = "";
  private cgroupDir?: string;
  private scopeName?: string;
  private shellOverflow = false;
  private killedByHost = false;

  constructor(private readonly options: WorkerSessionOptions) {
    this.handle = {
      session: options.session,
      tagging: null,
      prompt: (text) => this.prompt(text),
      abort: (reason) => this.abort(reason),
      close: () => this.close(),
    };
  }

  pid(): number | undefined {
    return typeof this.child?.pid === "number" ? this.child.pid : undefined;
  }

  alive(): boolean {
    return !!this.child && !this.exited;
  }

  async start(): Promise<void> {
    if (this.closed) throw new SandboxStartError(this.taskId, "session is closed");
    if (this.started && this.alive()) return;
    await this.destroyChild();
    this.workspace = this.writeSpec();
    this.sockDir = join(this.options.deps.paths.root, "run", this.taskId, "sock");
    mkdirSync(this.sockDir, { recursive: true, mode: 0o700 });
    chmodSync(this.sockDir, 0o700);
    const sockReal = realpathSync(this.sockDir);
    if (sockReal === this.workspace || sockReal.startsWith(`${this.workspace}${sep}`)) {
      throw new SandboxStartError(this.taskId, "rpc socket must not live in the workspace");
    }
    writeFileSync(join(this.sockDir, "ca.pem"), this.options.proxy.caPem, { mode: 0o644 });
    const rpcSock = join(this.sockDir, "rpc.sock");
    const modelSock = join(this.sockDir, "model.sock");
    this.shellOverflow = false;
    this.server = new SessionServer(this.taskId, {
      // Identity, grants and credentials stay on the host. The guest supplies only the action.
      appTool: async ({runId,toolCallId,params},signal) => {
        const {deps,session}=this.options;
        const task=deps.store.tasks.get(this.taskId);
        const run=deps.store.runs.findActive(session.id);
        if (!deps.mcp || !task || deps.store.tasks.isTerminal(task.status) ||
            run?.id !== runId || run.status !== "submitted")
          throw new Error("App request outside an active task");
        return mcpCommand({mcp:deps.mcp,store:deps.store,taskId:task.id,actorId:task.ownerId,
          sessionId:session.id,runId:()=>runId,allowedServerIds:task.definition.mcpServers??[]})
          .execute(toolCallId,params,signal);
      },
      submitResult: (params) => this.options.deps.workerControls.submitResult(params),
      emitJournal: (params) => this.emitJournal(params),
      onFatal: (reason) => {
        console.error(`[backend] task=${this.taskId} reason=${reason}`);
        this.killProcess();
      },
      onShellBytes: (total) => {
        if (total > OUTPUT_FORWARD_LIMIT && !this.shellOverflow) {
          this.shellOverflow = true;
          void this.shutdown("output limit");
        }
      },
    });
    await this.server.listen(rpcSock);
    await this.listenModel(modelSock);
    const placement = await this.options.ensurePlacement(this.taskId);
    try {
      this.launch(placement);
    } catch (error) {
      await this.destroyChild();
      if (error instanceof SandboxStartError) throw error;
      throw new SandboxStartError(
        this.taskId,
        `spawn failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    try {
      await this.server.waitForHello(this.options.helloTimeoutMs);
      this.started = true;
    } catch (error) {
      const wrapped = error instanceof SandboxStartError
        ? error
        : new SandboxStartError(
            this.taskId,
            error instanceof Error ? error.message : String(error),
            { cause: error },
          );
      await this.destroyChild();
      throw wrapped;
    }
  }

  async shutdown(reason: string): Promise<void> {
    await this.shutdownInner(reason);
  }

  private get taskId(): string {
    return this.options.session.owner;
  }

  private async prompt(text: string): Promise<void> {
    const deps = this.options.deps;
    const active = deps.store.runs.findActive(this.options.session.id);
    if (!active) return;
    let aborted = false;
    const redact = (message: string) => deps.redact?.(message) ?? message;
    try {
      if (!this.started || !this.alive()) await this.start();
      const cfg = deps.resolveModel("worker", this.options.modelName);
      this.options.proxy.register({
        id: cfg.provider,
        protocol: cfg.protocol ?? "openai-compatible",
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
      });
      const model: PromptModel = buildPromptModel({
        provider: cfg.provider,
        protocol: cfg.protocol,
        baseUrl: this.options.proxy.guestBaseUrl(cfg.provider),
        model: cfg.workerModel,
        maxTokens: cfg.maxTokens,
        apiKey: cfg.apiKey,
      });
      const payload = { runId: active.id, text, model };
      if (payloadHasSecret(payload, cfg.apiKey)) {
        throw new Error("refusing to send apiKey to the sandbox");
      }
      deps.events.emit({
        scope: this.taskId,
        kind: "prompt",
        summary: text.slice(0, 200),
        payload: {
          runId: active.id,
          model: this.options.modelName,
          resolvedModel: { provider: cfg.provider, id: cfg.workerModel },
        },
      });
      const finished = this.server!.expectFinish(active.id);
      try {
        await this.server!.request("session.prompt", payload, 30_000);
      } catch (error) {
        this.server!.cancelFinish(
          active.id,
          error instanceof Error ? error : new Error(String(error)),
        );
        throw error;
      }
      const result = await finished;
      if (this.server!.wasAborted(active.id) || result.status === "aborted") {
        aborted = true;
        return;
      }
      if (result.status === "failed") throw new Error(result.error || "sandbox run failed");
    } catch (error) {
      if (this.server?.wasAborted(active.id)) aborted = true;
      deps.store.runs.transition(active.id, "submitted", aborted ? "aborted" : "failed");
      deps.events.emit({
        scope: this.taskId,
        kind: "error",
        summary: redact(error instanceof Error ? error.message : String(error)),
        payload: { runId: active.id },
      });
      throw error;
    } finally {
      const run = deps.store.runs.get(active.id);
      if (run?.status === "submitted" && aborted) {
        deps.store.runs.transition(active.id, "submitted", "aborted");
      }
      if (run?.status === "submitted" && !aborted) {
        deps.store.runs.transition(active.id, "submitted", "completed");
      }
      const status = deps.store.runs.get(active.id)?.status;
      deps.events.emit({
        scope: this.taskId,
        kind: status === "completed" ? "run_completed" : status === "aborted" ? "aborted" : "run_failed",
        summary: `Run ${active.id} ${status ?? "ended"}`,
        payload: { runId: active.id },
      });
    }
  }

  private async abort(reason?: string): Promise<void> {
    const deps = this.options.deps;
    const active = deps.store.runs.findActive(this.options.session.id);
    if (active) {
      this.server?.markAborted(active.id);
      deps.store.runs.transition(
        active.id,
        active.status as "pending" | "submitted",
        "aborted",
      );
    }
    await this.shutdownInner(reason ?? "aborted");
    deps.events.emit({
      scope: this.taskId,
      kind: "aborted",
      summary: reason ?? "aborted",
    });
  }

  private async close(): Promise<void> {
    this.closed = true;
    if (this.server && this.alive()) {
      try {
        await this.server.request("session.close", {}, this.options.abortGraceMs);
      } catch {
        /* grace kill follows */
      }
    }
    await this.shutdownInner("close");
    await this.destroyChild();
  }

  private async shutdownInner(reason: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const active = this.options.deps.store.runs.findActive(this.options.session.id);
    if (active) this.server?.markAborted(active.id);
    if (this.server && this.alive()) {
      try {
        await this.server.request(
          "session.abort",
          { runId: active?.id ?? "", reason },
          this.options.abortGraceMs,
        );
      } catch {
        /* the process is killed after the grace period */
      }
    }
    const deadline = Date.now() + this.options.abortGraceMs;
    while (this.alive() && Date.now() < deadline) await delay(50);
    if (this.alive()) this.killProcess();
    this.started = false;
    this.stopping = false;
  }

  private writeSpec(): string {
    const { deps, session } = this.options;
    const task = deps.store.tasks.get(session.owner);
    if (!task) throw new Error(`Worker session ${session.owner} has no task`);
    validateWorkerTools(task.definition);
    const workspaceHost = this.options.cwd ?? task.workspacePath;
    let workspace: string;
    try {
      workspace = realpathSync(workspaceHost);
    } catch (error) {
      throw new SandboxStartError(session.owner, `workspace is not available: ${workspaceHost}`, {
        cause: error,
      });
    }
    const sessionDir = dirname(session.eventsPath);
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(deps.paths.taskSkills(session.owner), { recursive: true });
    const spec = {
      taskId: session.owner,
      sessionId: session.id,
      systemPrompt: this.options.systemPrompt ?? task.definition.systemPrompt,
      tools: task.definition.tools,
      mcpServers: task.definition.mcpServers,
      allowShell: task.definition.cli?.allowShell ?? false,
      skillsDir: "/skills",
      workspace: "/work",
      eventsPath: "/session/events.sqlite",
      agentDir: "/session/agent",
    };
    writeFileSync(join(sessionDir, "guest-spec.json"), JSON.stringify(spec), { mode: 0o600 });
    return workspace;
  }

  private listenModel(sockPath: string): Promise<void> {
    if (existsSync(sockPath)) unlinkSync(sockPath);
    const server = createServer((client) => {
      const upstream = connect(this.options.proxy.port, "127.0.0.1");
      client.pipe(upstream);
      upstream.pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    });
    this.modelServer = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => {
        try {
          chmodSync(sockPath, 0o600);
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  private launch(placement: CgroupPlacement): void {
    const sessionDir = dirname(this.options.session.eventsPath);
    const skillsDir = this.options.deps.paths.taskSkills(this.taskId);
    const base = buildSessionArgv({
      bwrapPath: this.options.bwrapPath,
      workspace: this.workspace,
      sessionDir,
      skillsDir,
      sockDir: this.sockDir,
      command: guestCommand(),
      roBinds: runtimeRoBinds(process.execPath),
      statusFd: placement.kind === "systemd" ? false : 3,
    });
    if (placement.kind === "subtree") {
      let taskDir: string;
      try {
        taskDir = ensureTaskCgroup(placement, this.taskId);
      } catch (error) {
        throw new SandboxStartError(
          this.taskId,
          `cgroup setup failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      this.cgroupDir = taskDir;
      this.options.onTaskCgroup(this.taskId, taskDir);
      this.spawn(["/bin/sh", "-c", MOVE_AND_EXEC, taskDir, ...base], { ...SESSION_SPAWN_ENV });
      return;
    }
    if (placement.kind === "systemd") {
      const safe = sanitizeTaskId(this.taskId);
      const scope = `opensuperagent-${safe}-${process.pid}-session.scope`;
      this.scopeName = scope;
      this.options.recordScope?.(scope);
      this.spawn(
        [
          "systemd-run",
          "--user",
          "--scope",
          "--collect",
          "--pipe",
          "--quiet",
          `--unit=${scope}`,
          `--slice=opensuperagent-${safe}.slice`,
          "-p",
          `MemoryMax=${placement.limits.memoryMaxSystemd}`,
          "-p",
          `CPUQuota=${placement.limits.cpuQuotaSystemd}`,
          "-p",
          `TasksMax=${placement.limits.pidsMax}`,
          "--",
          ...base,
        ],
        systemdHelperEnv(),
      );
      return;
    }
    this.spawn(base, { ...SESSION_SPAWN_ENV });
  }

  private spawn(argv: string[], env: NodeJS.ProcessEnv): void {
    let child: ChildProcess;
    try {
      child = this.options.runtime.spawn(argv[0]!, argv.slice(1), {
        env,
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
    } catch (error) {
      const coded = error as NodeJS.ErrnoException;
      throw new SandboxStartError(
        this.taskId,
        coded.code
          ? `spawn ${argv[0]} failed: ${coded.code}`
          : `spawn ${argv[0]} failed: ${coded.message}`,
        { cause: error },
      );
    }
    this.child = child;
    this.exited = false;
    this.killedByHost = false;
    const take = (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-8_192);
    };
    child.stdout?.on("data", (chunk: Buffer) => take(chunk));
    child.stderr?.on("data", (chunk: Buffer) => take(chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (this.started) return;
      this.server?.failStart(`spawn ${argv[0]} failed: ${error.code ?? error.message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) this.exited = true;
      if (this.killedByHost || this.stopping) return;
      const how = code ?? signal ?? "null";
      const detail = this.stderr.trim().slice(0, 400);
      if (!this.started) {
        const reason = detail
          ? `bwrap exited ${how} before hello: ${detail}`
          : `bwrap exited ${how} before hello`;
        this.server?.failStart(reason);
        return;
      }
      console.error(`[backend] task=${this.taskId} reason=sandbox child exited ${how}`);
    });
  }

  private killProcess(): void {
    this.killedByHost = true;
    if (this.cgroupDir) killCgroup(this.cgroupDir);
    if (this.scopeName) this.options.killScopeUnit?.(this.scopeName);
    if (!this.child || this.exited) return;
    try {
      this.child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }

  private async destroyChild(): Promise<void> {
    this.killProcess();
    this.server?.close();
    this.server = undefined;
    if (this.modelServer) {
      await new Promise<void>((resolve) => this.modelServer?.close(() => resolve()));
      this.modelServer = undefined;
    }
    this.child = undefined;
    this.started = false;
    this.exited = true;
    if (!this.sockDir) return;
    for (const name of ["rpc.sock", "model.sock"]) {
      const path = join(this.sockDir, name);
      if (!existsSync(path)) continue;
      try {
        unlinkSync(path);
      } catch {
        /* already gone */
      }
    }
  }

  private emitJournal(params: JournalParams): void {
    const redact = this.options.deps.redact ?? ((message: string) => message);
    let payload = params.payload;
    if (payload !== undefined) {
      try {
        payload = JSON.parse(redact(JSON.stringify(payload))) as unknown;
      } catch {
        payload = redact(String(payload));
      }
    }
    this.options.deps.events.emit({
      scope: params.scope,
      kind: params.kind,
      summary: redact(params.summary).slice(0, 500),
      payload,
    });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
