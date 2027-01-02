import { mkdirSync } from "node:fs";
import type { AppConfig } from "./config.js";
import { DataPaths, DATA_SUBDIRS } from "./paths.js";
import { InstanceLock } from "./instance-lock.js";
import { Store } from "./storage/index.js";
import { Ingress } from "./ingress/index.js";
import { DeliveryService } from "./delivery/index.js";
import { ConsoleChannelIngress } from "./channels/index.js";
import { WorkspaceManager, CommandRunner } from "./execution/index.js";
import {
  BwrapBackend,
  createBackendRegistry,
  executionBackendId,
  InProcessBackend,
  logBackendReport,
  type ExecutionBackend,
} from "./execution/backend/index.js";
import { SessionManager, type FacadeFactory } from "./session/index.js";
import { ensurePizzaRuntime } from "./session/pizza-agent.js";
import { RouterTools, RouterLoop } from "./router/index.js";
import { buildRouterSystemPrompt } from "./router/prompts.js";
import { AgentControls, AgentLoop } from "./agent/index.js";
import { buildAgentPrompt, agentCapabilities } from "./agent/loop.js";
import { notifyParent } from "./agent/notify-parent.js";
import { readProjectContext } from "./agent/project-context.js";
import { buildWatchdogSystemPrompt } from "./watchdog/index.js";
import type { ModelSelection } from "./types.js";
import { Supervisor } from "./supervisor/index.js";
import { WatchdogLoop } from "./watchdog/index.js";
import { Scheduler } from "./schedule/index.js";
import { EventBus } from "./events/bus.js";
import { loadLlmConfig } from "./llm/index.js";
import { SettingsStore } from "./settings/store.js";
import { Adapters } from "./channels/adapters/index.js";
import { GithubPolling } from "./channels/github-polling.js";
import { FeishuConnection } from "./channels/feishu-connection.js";
import { ChannelManager } from "./channels/manager.js";
import { McpManager } from "./mcp/manager.js";
import {
  AllowAllPolicyGate,
  JournalAuditSink,
  type RuntimeHooks,
} from "./runtime/hooks.js";
import { RetentionService } from "./runtime/retention.js";
import { RuntimeManager } from "./runtime/manager.js";
import type { IngressInput } from "./types.js";
import type { LlmConfig } from "./llm/types.js";
import type { IngressResult } from "./ingress/index.js";

function routeTargetIds(decision: IngressResult["decision"]): string[] {
  if (decision?.kind === "task") return [decision.taskId];
  if (decision?.kind === "tasks") return decision.taskIds;
  return [];
}

function routeObserverIds(decision: IngressResult["decision"]): string[] {
  if (
    decision?.kind === "task" ||
    decision?.kind === "tasks" ||
    decision?.kind === "router"
  )
    return decision.observerTaskIds ?? [];
  return [];
}

export class App {
  readonly paths: DataPaths;
  readonly store: Store;
  readonly lock: InstanceLock;
  readonly events: EventBus;
  readonly ingress: Ingress;
  readonly scheduler: Scheduler;
  readonly delivery: DeliveryService;
  readonly console: ConsoleChannelIngress;
  readonly workspaces: WorkspaceManager;
  readonly runner: CommandRunner;
  readonly sessions: SessionManager;
  readonly routerTools: RouterTools;
  readonly routerLoop: RouterLoop;
  readonly agentControls: AgentControls;
  readonly agentLoop: AgentLoop;
  readonly watchdogLoop: WatchdogLoop;
  readonly supervisor: Supervisor;
  readonly settings: SettingsStore;
  readonly adapters: Adapters;
  readonly githubPolling: GithubPolling;
  readonly feishuConnection: FeishuConnection;
  readonly channelManager: ChannelManager;
  readonly hooks: RuntimeHooks;
  readonly mcp: McpManager;
  readonly retention: RetentionService;
  readonly runtime: RuntimeManager;
  private readonly backend: ExecutionBackend;
  private readonly hasTestFacade: boolean;
  get engineMode(): "pizza" {
    return "pizza";
  }
  get agentMode(): "llm" | "unconfigured" {
    return this.hasTestFacade || this.settings.ready ? "llm" : "unconfigured";
  }

  private pumpTimer: NodeJS.Timeout | null = null;
  private wakeTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private pendingPumps = new Set<Promise<void>>();
  private lastPumpError: {
    summary: string;
    count: number;
    lastEmitAt: number;
    lastSeenAt: number;
  } | null = null;

  /**
   * The pump runs every ~400ms, so an error that repeats every tick (for
   * example a broken provider config) would flood the journal. Emit the
   * first occurrence immediately, then suppress identical repeats and
   * re-report at most once every 30s with a repeat count. When the same
   * error reappears only after a quiet gap, the earlier incident is over:
   * report it as a fresh occurrence instead of inflating the old count.
   */
  private emitPumpError(error: unknown): void {
    const summary = this.settings.redact(String(error));
    const now = Date.now();
    const last = this.lastPumpError;
    if (last && last.summary === summary) {
      last.count += 1;
      const freshIncident = now - last.lastSeenAt > 10_000;
      last.lastSeenAt = now;
      if (freshIncident) {
        last.count = 1;
        last.lastEmitAt = now;
        this.events.emit({ scope: "system", kind: "error", summary });
        return;
      }
      if (now - last.lastEmitAt < 30_000) return;
      this.events.emit({
        scope: "system",
        kind: "error",
        summary: `${summary} (repeated ${last.count}x; further duplicates suppressed)`,
      });
      last.lastEmitAt = now;
      return;
    }
    this.lastPumpError = { summary, count: 1, lastEmitAt: now, lastSeenAt: now };
    this.events.emit({ scope: "system", kind: "error", summary });
  }

  constructor(
    readonly config: AppConfig,
    opts?: { testFacadeFactory?: FacadeFactory; legacyLlm?: LlmConfig | null },
  ) {
    // The constructor cannot await preflight. Unregistered ids fail here,
    // before SessionManager, so a test facade cannot stand in for selection.
    // preflight and the startup report run at the beginning of start().
    this.backend = createBackendRegistry().create(
      executionBackendId(config),
      config,
    );
    this.paths = new DataPaths(config.instance.data_root);
    this.lock = new InstanceLock(this.paths.instanceLock);
    this.store = Store.open(this.paths.stateDb);
    this.events = new EventBus(this.store.db);
    this.hasTestFacade = !!opts?.testFacadeFactory;
    this.settings = new SettingsStore(
      this.paths.root,
      opts?.legacyLlm === undefined
        ? loadLlmConfig(process.cwd(), this.paths.root)
        : opts.legacyLlm,
    );
    this.adapters = new Adapters(this.settings, this.store);
    this.ingress = new Ingress(this.store, this.paths, config, (source) => {
      // Schedules are internal: they are declared in the same config file that
      // declares the external sources, so they do not need their own entry.
      if (source === "schedule") return true;
      if (source === "github" || source === "feishu" || source === "webhook")
        return this.settings.adapters[source].enabled;
      if (source === "discord" || source === "telegram")
        return this.settings.channels.some(
          (c) => c.type === source && c.enabled,
        );
      return config.sources.some((s) => s.source === source);
    });
    this.scheduler = new Scheduler(config.schedules, {
      submit: (input) => {
        const result = this.store.transaction(() => {
          const res = this.ingress.accept(input);
          if (res.duplicate) return res;
          const spec = input.payload as { scheduleId: string; firedFor: string; manual?: boolean };
          const schedule = this.store.schedules.get(spec.scheduleId)!;
          this.store.schedules.recordRun(res.trigger.id, schedule.id, !!spec.manual, spec.firedFor);
          if (schedule.definition) {
            // A pinned agent must never fall back to a different model-selected role.
            this.store.inbox.markDone(res.inboxItemIds);
            try {
              this.routerTools.startTask({
                sessionId: "schedule", toolCallId: res.trigger.id, runId: res.trigger.id,
                triggerIds: [res.trigger.id], definition: schedule.definition,
                objective: schedule.objective, repoId: schedule.repoId,
              });
            } catch (error) {
              const reason = this.settings.redact(String(error)).slice(0, 500);
              this.store.db.prepare("UPDATE schedule_runs SET error=? WHERE trigger_id=?")
                .run(reason, res.trigger.id);
              this.delivery.enqueue({
                channel: "schedule", target: res.trigger.id,
                content: `${schedule.id}: ${reason}`, idempotencyKey: `schedule-error:${res.trigger.id}`,
              });
            }
          }
          return res;
        });
        this.requestPump();
        return result;
      },
      events: this.events,
      store: this.store,
    });
    this.hooks = {
      policy: new AllowAllPolicyGate(),
      audit: new JournalAuditSink(this.events, (msg) =>
        this.settings.redact(msg),
      ),
    };
    this.mcp = new McpManager(this.settings, this.events, this.hooks);
    this.delivery = new DeliveryService(
      this.store,
      (delivery, error) =>
        this.events.emit({
          scope: "system",
          kind: "delivery",
          summary: `Delivery ${delivery.id} ${delivery.status}${error ? `: ${this.settings.redact(error)}` : ""}`,
          payload: {
            deliveryId: delivery.id,
            channel: delivery.channel,
            status: delivery.status,
          },
        }),
      {
        maxRetryAttempts: config.delivery.max_retry_attempts,
        baseRetryMs: config.delivery.base_retry_ms,
        onEnqueue: () => this.requestPump(),
        onScheduleRetry: (delayMs) => this.requestPump(delayMs + 50),
      },
    );
    this.delivery.register(this.adapters.github);
    this.delivery.register(this.adapters.feishu);
    this.delivery.register(this.adapters.webhook);
    this.delivery.register(this.adapters.discord);
    this.delivery.register(this.adapters.telegram);
    this.console = new ConsoleChannelIngress(this.ingress);
    this.workspaces = new WorkspaceManager(this.paths);
    this.retention = new RetentionService(
      this.store,
      this.paths,
      config,
      this.workspaces,
      this.events,
    );
    this.runtime = new RuntimeManager(
      this.store,
      this.paths,
      this.settings,
      this.events,
    );
    const runtimeShell = this.runtime.wrapShellExecutor(this.backend.shell());
    this.runner = new CommandRunner(
      this.store,
      this.paths,
      config,
      runtimeShell,
    );

    const onTaskSettled = (id: string) => {
      void this.runtime.onTaskSettled(id).catch(() => {});
      if (notifyParent(this.store, this.events, id)) this.requestPump();
    };
    this.routerTools = new RouterTools(
      this.store,
      this.paths,
      this.delivery,
      this.workspaces,
      (taskId, operationId) => {
        void this.stopTaskExecution(taskId, operationId);
      },
      {
        get: (id) => this.store.catalog.getDefinition(id),
        list: () => this.store.catalog.listActiveDefinitions(),
      },
      {
        getRepoAuth: (repoId) => {
          const secret = this.settings.getRepoSecret(repoId);
          if (!secret) return undefined;
          const repo = this.store.repositories.get(repoId);
          return repo?.authMode === "ssh" ? { sshKey: secret } : { token: secret };
        },
        acknowledgeFeishu: () => this.settings.adapters.feishu.acknowledgeTasks,
        onTaskSettled,
      },
    );
    this.agentControls = new AgentControls(
      this.store,
      this.delivery,
      onTaskSettled,
    );

    const deps = {
      store: this.store,
      routerTools: this.routerTools,
      agentControls: this.agentControls,
      events: this.events,
    };
    const facadeDeps = {
      ...deps,
      paths: this.paths,
      resolveModel: (owner: "router" | "agent", profile?: string) =>
        this.settings.resolve(owner, profile),
      resolveSelection: (selection: { providerId: string; model: string }) =>
        this.settings.resolveSelection(selection),
      resolveRun: (session: { owner: string }) => this.resolveRun(session),
      routerSystemPrompt: () => this.routerPrompt(),
      redact: (message: string) => this.settings.redact(message),
      agentBudget: config.agent,
      mcp: this.mcp,
      hooks: this.hooks,
      onWake: () => this.requestPump(),
      shellOverride: runtimeShell,
      runtime: this.runtime,
    };
    // Shell runner keeps every Pizza facade in this process. Session runner
    // moves Agent facades into bwrap; Router and Watchdog stay in-process.
    if (this.backend instanceof InProcessBackend) {
      this.backend.bindFacadeDeps(facadeDeps);
    } else if (this.backend instanceof BwrapBackend) {
      this.backend.bindFacadeDeps(facadeDeps);
    }
    this.sessions = new SessionManager(
      this.store,
      this.paths,
      opts?.testFacadeFactory ?? this.backend.facadeFactory(),
    );
    this.routerLoop = new RouterLoop(
      this.store,
      this.sessions,
      config,
      this.paths,
      () => this.routerPrompt(),
      this.delivery,
    );
    this.agentLoop = new AgentLoop(
      this.store,
      this.sessions,
      this.agentControls,
      this.events,
      config.instance.max_active_tasks,
      this.paths,
      (message) => this.settings.redact(message),
      () => this.mcp.labels(),
      this.runtime,
    );
    this.watchdogLoop = new WatchdogLoop(
      this.store,
      this.sessions,
      this.paths,
      this.events,
      config,
      this.delivery,
    );
    this.supervisor = new Supervisor(
      this.store,
      config,
      this.sessions,
      (taskId, reason) => this.backend.killScope(taskId, reason),
    );
    this.githubPolling = new GithubPolling(
      this.settings,
      this.store,
      this.adapters.github,
      (input) => {
        this.submitExternal(input);
        this.requestPump();
      },
    );
    this.feishuConnection = new FeishuConnection(
      this.settings,
      this.adapters.feishu,
      (input) => {
        this.submitExternal(input);
        this.requestPump();
      },
      this.events,
    );
    this.channelManager = new ChannelManager(
      this.settings,
      (input) => {
        this.submitExternal(input);
        this.requestPump();
      },
      this.events,
      this.store,
    );
  }

  async start(): Promise<void> {
    const report = await this.backend.preflight({ required: true });
    logBackendReport(report);
    if (!this.hasTestFacade) await ensurePizzaRuntime();
    ensureDataDirs(this.paths.root);
    this.lock.acquire();

    const migrated = this.migrateLegacyAgentTools();
    if (migrated > 0)
      console.log(`[recover] migrated ${migrated} legacy agent definitions`);

    for (const task of this.store.tasks.listOpen()) {
      for (const child of this.store.tasks.listChildren(task.id)) {
        if (this.store.tasks.isTerminal(child.status)) notifyParent(this.store, this.events, child.id);
      }
    }
    const ops = this.runner.recoverIncomplete();
    if (ops > 0) console.log(`[recover] finalized ${ops} operations`);

    const runs = await this.sessions.recoverIncomplete();
    if (runs > 0) console.log(`[recover] handled ${runs} incomplete runs`);

    for (const t of this.store.triggers.listPending()) {
      this.store.triggers.setStatus(t.id, "pending", "routed");
      this.store.inbox.insertOrGet({ target: "router", triggerId: t.id });
    }

    if (!this.hasTestFacade && this.settings.ready) {
      await this.sessions.open("router", {
        systemPrompt: this.routerPrompt(),
        model: this.config.models.router,
      });
    }

    this.delivery.recoverInterrupted();
    await this.delivery.flushPending();

    this.supervisor.start();
    this.retention.start();
    await this.runtime.start();
    this.mcp.reconcile();
    this.githubPolling.reconcile();
    this.feishuConnection.reconcile();
    this.channelManager.reconcile();
    // Event-driven wake-ups handle active traffic immediately; this fallback
    // sweep handles scheduled cron minutes, operation polling and retry timers.
    this.pumpTimer = setInterval(() => {
      void this.pump();
    }, this.config.instance.pump_fallback_ms);
    this.pumpTimer.unref();
    this.requestPump();

    this.events.emit({
      scope: "system",
      kind: "started",
      summary: `OpenSuperAgent started (data_root=${this.paths.root}, agent=${this.agentMode})`,
    });
    console.log(`[app] data_root=${this.paths.root}`);
    console.log(`[app] agent=${this.agentMode}`);
  }

  async stop(): Promise<void> {
    if (this.pumpTimer) {
      clearInterval(this.pumpTimer);
      this.pumpTimer = null;
    }
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    this.stopping = true;
    this.retention.stop();
    this.githubPolling.stop();
    this.feishuConnection.stop();
    await this.channelManager.stop();
    this.supervisor.stop();
    await this.sessions.closeAll();
    await this.mcp.close();
    await Promise.allSettled([...this.pendingPumps]);
    await this.runtime.close();
    await this.backend.close();
    this.lock.release();
    this.store.close();
  }

  /**
   * Schedule an event-driven pump wake-up. Coalesces bursts into a single tick
   * so idle instances do not spin on 400ms SQLite polls.
   */
  requestPump(delayMs = 15): void {
    if (this.stopping || !this.pumpTimer) return;
    if (this.wakeTimer) {
      if (delayMs > 0) return;
      clearTimeout(this.wakeTimer);
    }
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.pump();
    }, Math.max(0, delayMs));
    this.wakeTimer.unref();
  }

  private submitToAgent(text: string, definition: string): IngressResult {
    return this.store.transaction(() => {
      const result = this.console.submit({ text });
      const trigger = result.trigger.id;
      this.store.inbox.markDone(result.inboxItemIds);
      const { taskId } = this.routerTools.startTask({
        sessionId: "console", runId: trigger, toolCallId: trigger,
        triggerIds: [trigger], objective: text, definition,
      });
      const item = this.store.inbox.findByTargetTrigger(taskId, trigger)!;
      return { ...result, decision: { kind: "tasks", taskIds: [taskId] },
        inboxItemId: item.id, inboxItemIds: [item.id] };
    });
  }

  submitConsole(input: {
    text: string;
    definition?: string;
    actorId?: string;
    taskId?: string | null;
    threadId?: string | null;
    steer?: boolean;
    stopTaskId?: string;
  }): IngressResult {
    const result = input.definition
      ? this.submitToAgent(input.text, input.definition)
      : this.console.submit(input);
    if (input.steer) {
      for (const taskId of routeTargetIds(result.decision))
        void this.sessions.get(taskId)?.abort("steer");
    }
    const scopes = [
      ...(result.decision?.kind === "tasks"
        ? result.decision.taskIds
        : [input.taskId ?? "router"]),
      ...routeObserverIds(result.decision),
    ];
    for (const scope of new Set(scopes)) {
      this.events.emit({
        scope,
        kind: "ingress",
        summary: input.text.slice(0, 120),
        payload: {
          triggerId: result.trigger.id,
          decision: result.decision,
          duplicate: result.duplicate,
        },
      });
    }
    if (
      result.decision?.kind === "control" &&
      result.decision.action === "stop"
    ) {
      this.handleStop(result.decision.taskId);
    }
    this.requestPump(0);
    return result;
  }

  /**
   * Pre-native-CLI definitions list bare command names (read/write/edit/skill)
   * plus task verbs (exec/start/stop/submit_result) that no longer exist.
   * Rewrite them once so editing a definition never silently drops its tools.
   */
  private migrateLegacyAgentTools(): number {
    const RENAME: Record<string, string> = {
      read: "_read",
      write: "_write",
      edit: "_edit",
      skill: "_skill",
    };
    const DROP = new Set(["exec", "start", "stop", "submit_result", "_submit_result"]);
    let count = 0;
    for (const { spec, active } of this.store.catalog.listDefinitions()) {
      const tools = [
        ...new Set(
          spec.tools
            .map((name) => RENAME[name] ?? name)
            .filter((name) => !DROP.has(name)),
        ),
      ];
      if (tools.join("") === spec.tools.join("")) continue;
      try {
        this.store.catalog.upsertDefinition({ ...spec, tools }, active);
        count += 1;
      } catch {
        // Leave unmigratable definitions untouched; the runtime error names them.
      }
    }
    return count;
  }

  /** Router prompt rebuilt per call so definition and repository edits apply at once. */
  routerPrompt(): string {
    return buildRouterSystemPrompt(
      this.config,
      this.store.catalog.listActiveDefinitions(),
      this.config.router.instructions,
      this.store.repositories.list(),
      this.mcp.labels(),
    );
  }

  /** System prompt and model selection for the next run of this session. */
  resolveRun(session: { owner: string }): {
    systemPrompt: string;
    selection: ModelSelection | null;
  } {
    if (session.owner === "router")
      return { systemPrompt: this.routerPrompt(), selection: null };
    if (session.owner === "watchdog")
      return { systemPrompt: buildWatchdogSystemPrompt(), selection: null };
    const task = this.store.tasks.get(session.owner);
    if (!task) throw new Error(`Agent session ${session.owner} has no task`);
    return {
      systemPrompt: buildAgentPrompt(
        task.definition.systemPrompt,
        task.definition.skills,
        readProjectContext(task.workspacePath),
        agentCapabilities(this.store, task.definition, this.mcp.labels()),
        this.runtime.runtimePromptForTask(task),
      ),
      selection: task.definition.modelSelection ?? null,
    };
  }

  submitExternal(input: IngressInput): IngressResult {
    const result = this.store.transaction(() => {
      const accepted = this.ingress.accept(input);
      if (
        input.source === "feishu" &&
        input.threadId &&
        !accepted.duplicate &&
        accepted.trigger.status !== "ignored"
      ) {
        const payload = input.payload as { messageId: string; chatId: string };
        const messageId = input.threadId.endsWith(":p2p")
          ? payload.messageId
          : input.threadId.split(":").at(-1)!;
        this.store.db
          .prepare(
            `INSERT INTO channel_routes (channel, thread_id, target, updated_at) VALUES ('feishu', ?, ?, ?)
          ON CONFLICT(channel, thread_id) DO UPDATE SET target = excluded.target, updated_at = excluded.updated_at`,
          )
          .run(
            input.threadId,
            JSON.stringify({ messageId, chatId: payload.chatId }),
            new Date().toISOString(),
          );
      } else if (
        (input.source === "discord" || input.source === "telegram") &&
        input.threadId &&
        !accepted.duplicate &&
        accepted.trigger.status !== "ignored"
      ) {
        const instanceId = (input.payload as { instanceId?: unknown } | null)
          ?.instanceId;
        if (typeof instanceId === "string" && instanceId.length > 0) {
          this.store.db
            .prepare(
              `INSERT INTO channel_routes (channel, thread_id, target, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(channel, thread_id) DO UPDATE SET target = excluded.target, updated_at = excluded.updated_at`,
            )
            .run(
              input.source,
              input.threadId,
              JSON.stringify({ instanceId }),
              new Date().toISOString(),
            );
        }
      }
      return accepted;
    });
    const scopes = [
      ...(result.decision?.kind === "tasks"
        ? result.decision.taskIds
        : [result.decision?.kind === "task" ? result.decision.taskId : "router"]),
      ...routeObserverIds(result.decision),
    ];
    for (const scope of new Set(scopes)) {
      this.events.emit({
        scope,
        kind: "ingress",
        summary: `${input.source}: ${input.preview.slice(0, 120)}`,
        payload: {
          triggerId: result.trigger.id,
          source: input.source,
          decision: result.decision,
          duplicate: result.duplicate,
        },
      });
    }
    if (result.decision?.kind === "control")
      this.handleStop(result.decision.taskId);
    return result;
  }

  /**
   * Task stop: kill the backend scope, then abort the facade and the runner.
   * The event follows those calls. A scope failure still aborts the session.
   */
  private async stopTaskExecution(
    taskId: string,
    operationId: string | null,
  ): Promise<void> {
    try {
      await this.backend.killScope(taskId, "stop");
    } catch (err) {
      console.error(`[app] killScope ${taskId} failed`, err);
    }
    try {
      await this.sessions.get(taskId)?.abort("stop");
    } catch (err) {
      console.error(`[app] abort ${taskId} failed`, err);
    }
    if (operationId) this.runner.stop(operationId);
    this.events.emit({
      scope: taskId,
      kind: "stop",
      summary: `Task ${taskId} stopped`,
    });
  }

  handleStop(taskId: string): void {
    const session = this.store.sessions.getByOwner("router");
    const run = session ? this.store.runs.findActive(session.id) : null;
    this.routerTools.stopTask({
      sessionId: session?.id ?? "router",
      toolCallId: `ctrl:stop:${taskId}:${Date.now()}`,
      runId: run?.id ?? "control",
      taskId,
    });
  }

  pump(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    const promise = this.pumpOnce();
    this.pendingPumps.add(promise);
    void promise.finally(() => this.pendingPumps.delete(promise));
    return promise;
  }
  private async pumpOnce(): Promise<void> {
    try {
      const completed = this.runner.poll();
      for (const opId of completed) {
        this.agentLoop.notifyOperationComplete(opId);
        this.events.emit({
          scope: this.store.operations.get(opId)?.taskId ?? "system",
          kind: "operation",
          summary: `Operation ${opId} finished`,
          payload: { operationId: opId },
        });
      }

      const canRun = this.hasTestFacade || this.settings.ready;
      const scheduled = canRun ? this.scheduler.tick() : 0;
      const progress = await Promise.allSettled([
        canRun ? this.routerLoop.tick() : Promise.resolve(false),
        canRun ? this.agentLoop.tickAll() : Promise.resolve(0),
        canRun ? this.watchdogLoop.tick() : Promise.resolve(false),
        this.delivery.flushPending(),
      ]);
      for (const result of progress)
        if (result.status === "rejected") this.emitPumpError(result.reason);
      const routed = progress[0]?.status === "fulfilled" && progress[0].value;
      const worked =
        progress[1]?.status === "fulfilled" ? Number(progress[1].value) : 0;
      const watched =
        progress[2]?.status === "fulfilled" && progress[2].value === true;
      const sent =
        (progress[3]?.status === "fulfilled" ? Number(progress[3].value) : 0) +
        (await this.delivery.flushPending());
      if (
        routed ||
        worked > 0 ||
        watched ||
        scheduled > 0 ||
        sent > 0 ||
        completed.length > 0
      ) {
        // Chain another immediate pass while work is still flowing (e.g. Router
        // just spawned a Task or a subtask just reported back).
        this.requestPump(10);
      }
    } catch (err) {
      console.error("[pump]", err);
      this.emitPumpError(err);
    }
  }
}

export function ensureDataDirs(root: string): void {
  mkdirSync(root, { recursive: true });
  for (const sub of DATA_SUBDIRS) {
    mkdirSync(`${root}/${sub}`, { recursive: true });
  }
}
