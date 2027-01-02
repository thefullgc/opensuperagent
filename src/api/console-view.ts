import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Trigger } from "../types.js";
import type { App } from "../app.js";
import { rows } from "../storage/db.js";

/** Read models for the console. All relationships come from durable records. */
export class ConsoleView {
  constructor(private readonly app: App) {}

  overview() {
    const { store, config } = this.app;
    const runCounts = new Map(
      rows<{ owner: string; count: number }>(
        store.db
          .prepare(
            `SELECT s.owner, COUNT(r.id) AS count FROM sessions s
       JOIN runs r ON r.session_id = s.id GROUP BY s.owner`,
          )
          .all(),
      ).map((r) => [r.owner, r.count]),
    );
    const tasks = store.tasks.list().map((task) => ({
      ...task,
      source: store.triggers.get(task.originTriggerId)?.source ?? "console",
      runCount: runCounts.get(task.id) ?? 0,
    }));
    const sourceCounts = rows<{
      source: string;
      count: number;
      lastAt: string;
    }>(
      store.db
        .prepare(
          `SELECT source, COUNT(*) AS count, MAX(created_at) AS lastAt
        FROM triggers GROUP BY source`,
        )
        .all(),
    );
    const feishu = this.app.feishuConnection.snapshot();
    const github = this.app.settings.adapters.github;
    const poll = this.app.githubPolling.snapshot();
    const polling = github.enabled && github.receiveMode === "polling";
    const pollTransport = poll.error ? "failed" : poll.lastSuccess ? "available" : "connecting";
    const configurable = ["github", "feishu", "webhook", "discord", "telegram"];
    const isConfigurable = (id: string): id is keyof typeof this.app.settings.adapters =>
      configurable.includes(id);
    const sources = [
      ...new Set([
        "console",
        "feishu",
        "github",
        "webhook",
        "discord",
        "telegram",
        ...config.sources.map((s) => s.source),
        ...sourceCounts.map((s) => s.source),
      ]),
    ]
      .filter((s) => s !== "system")
      .map((id) => ({
        id,
        configured:
          id === "console" ||
          (id === "discord" || id === "telegram"
            ? this.app.settings.channels.some((c) => c.type === id && c.enabled)
            : isConfigurable(id)
              ? this.app.settings.adapters[id].enabled
              : config.sources.some((s) => s.source === id)),
        // A source allowlist does not mean a transport adapter is connected.
        transport:
          (id === "discord" || id === "telegram") &&
          this.app.settings.channels.some((c) => c.type === id && c.enabled)
            ? (Object.values(this.app.channelManager.status()).some(
                (st) => st.type === id && st.state === "connected",
              )
                ? "available"
                : Object.values(this.app.channelManager.status()).some(
                      (st) => st.type === id && st.state === "failed",
                    )
                  ? "failed"
                  : "connecting")
            : id === "github" && polling
            ? pollTransport
            : id === "feishu" && feishu.enabled && feishu.mode === "websocket"
            ? feishu.state === "connected"
              ? "available"
              : feishu.state
            : id === "console" ||
                (isConfigurable(id) && this.app.settings.adapters[id].enabled)
              ? "available"
              : "disabled",
        implemented: ["console", ...configurable].includes(id),
        ...(id === "github" ? { receiveMode: github.receiveMode } : {}),
        ...(id === "github" && polling ? { poll } : {}),
        ...(id === "feishu"
          ? { receiveMode: feishu.mode, connectionState: feishu.state }
          : {}),

        count: sourceCounts.find((s) => s.source === id)?.count ?? 0,
        lastAt: sourceCounts.find((s) => s.source === id)?.lastAt ?? null,
      }));
    const definitions = store.catalog.listDefinitions();
    const schedules = store.schedules.list();
    const routerRuns = this.runs("router");
    return {
      tasks,
      definitions: definitions.filter(d => d.active).map(d => d.spec),
      inactiveDefinitions: definitions.filter(d => !d.active).map(d => d.spec),
      skills: store.catalog.listSkills(),
      sources,
      router: {
        model: routerModelLabel(this.app),
        instructions: this.app.config.router.instructions,
        runs: routerRuns,
        queued: store.inbox.listPending("router").length,
        active: routerRuns.some(
          (r) => r.status === "pending" || r.status === "submitted",
        ),
        journal: this.app.events.list("router", 100),
      },
      events: this.app.events.list(undefined, 100),
      stats: {
        total: tasks.length,
        deliveryIssues: Number(store.db.prepare(
          "SELECT COUNT(*) AS n FROM deliveries WHERE status IN ('failed', 'unknown')",
        ).get()?.n ?? 0),
        pendingDeliveries: Number(store.db.prepare(
          "SELECT COUNT(*) AS n FROM deliveries WHERE status IN ('pending', 'sending')",
        ).get()?.n ?? 0),
        active: tasks.filter((t) => t.status === "active").length,
        open: tasks.filter((t) => !store.tasks.isTerminal(t.status)).length,
        completed: tasks.filter((t) => t.status === "completed").length,
        capacity: config.instance.max_active_tasks,
        runs: Number(
          store.db.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n ?? 0,
        ),
        messages: sourceCounts
          .filter((s) => s.source !== "system")
          .reduce((n, s) => n + s.count, 0),
        ...this.tokenTotals(),
        repositories: store.repositories.list().length,
        schedules: schedules.length,
        enabledSchedules: schedules.filter(s => s.enabled).length,
        mcpServers: this.app.settings.mcpServers.length,
      },
      agent: this.app.agentMode,
      generatedAt: new Date().toISOString(),
    };
  }

  runs(owner: string) {
    const session = this.app.store.sessions.getByOwner(owner);
    if (!session) return [];
    const records = rows<{
      id: string;
      status: string;
      inputTokens: number | null;
      outputTokens: number | null;
      createdAt: string;
      updatedAt: string;
    }>(
      this.app.store.db
        .prepare(
          `SELECT id, status, input_tokens AS inputTokens, output_tokens AS outputTokens,
        created_at AS createdAt, updated_at AS updatedAt
        FROM runs WHERE session_id = ? ORDER BY created_at, rowid`,
        )
        .all(session.id),
    );
    return records.map((run) => ({
      ...run,
      inputs: this.inputs(run.id),
      actions: this.app.store.toolActions.listByRun(run.id),
    }));
  }

  private inputs(runId: string) {
    return rows<{
      id: string;
      source: string;
      preview: string;
      steer: number;
      threadId: string | null;
      createdAt: string;
    }>(
      this.app.store.db
        .prepare(
          `SELECT t.id, t.source, t.preview, i.steer, t.thread_id AS threadId, t.created_at AS createdAt FROM inbox i
        JOIN triggers t ON t.id = i.trigger_id WHERE i.run_id = ? ORDER BY i.created_at`,
        )
        .all(runId),
    );
  }

  routerRun(id: string) {
    const run = this.app.store.runs.get(id);
    const session = this.app.store.sessions.getByOwner("router");
    if (!run || run.sessionId !== session?.id) return null;
    const journal = rows<{
      id: string;
      scope: string;
      kind: string;
      summary: string;
      payload: string;
      created_at: string;
    }>(
      this.app.store.db
        .prepare(
          "SELECT * FROM journal WHERE scope = 'router' AND json_extract(payload, '$.runId') = ? ORDER BY created_at, rowid",
        )
        .all(id),
    ).map((event) => ({
      id: event.id,
      scope: event.scope,
      kind: event.kind,
      summary: event.summary,
      payload: JSON.parse(event.payload) as unknown,
      createdAt: event.created_at,
    }));
    const argumentsByCall = new Map<string, Record<string, unknown>>();
    for (const event of journal) {
      if (
        event.kind !== "tool" ||
        !event.payload ||
        typeof event.payload !== "object"
      )
        continue;
      const payload = event.payload as Record<string, unknown>;
      if (
        typeof payload.toolCallId === "string" &&
        payload.args &&
        typeof payload.args === "object" &&
        !Array.isArray(payload.args)
      )
        argumentsByCall.set(
          payload.toolCallId,
          payload.args as Record<string, unknown>,
        );
    }
    const actions = this.app.store.toolActions.listByRun(id).map((action) => {
      const result =
        action.result && typeof action.result === "object"
          ? (action.result as Record<string, unknown>)
          : {};
      return {
        ...action,
        args: argumentsByCall.get(action.toolCallId) ?? null,
        replyText:
          action.tool === "reply" && typeof result.deliveryId === "string"
            ? (this.app.store.deliveries.get(result.deliveryId)?.content ??
              null)
            : null,
      };
    });
    const prompt = journal.find((event) => event.kind === "prompt")?.payload as
      | { resolvedModel?: { provider?: unknown; id?: unknown } }
      | null
      | undefined;
    const resolved = prompt?.resolvedModel;
    const model =
      typeof resolved?.provider === "string" && typeof resolved.id === "string"
        ? { provider: resolved.provider, model: resolved.id }
        : null;
    return { ...run, inputs: this.inputs(id), actions, journal, model };
  }

  taskFlow(id: string) {
    const task = this.app.store.tasks.get(id);
    if (!task) return null;
    const { store } = this.app;
    const origin = store.triggers.get(task.originTriggerId);
    const taskRuns = this.runs(id);
    const deliveryIds = new Set(
      taskRuns
        .flatMap((run) => run.actions)
        .map((a) => (a.result as { deliveryId?: string } | null)?.deliveryId)
        .filter(Boolean),
    );
    const routerRuns = this.runs("router").filter((run) =>
      run.actions.some((action) => {
        const result = action.result as { taskId?: string } | null;
        return result?.taskId === id;
      }),
    );
    return {
      task,
      origin,
      runs: taskRuns,
      routerRuns,
      journal: this.app.events.list(id, 300),
      subscriptions: rows<{ threadId: string }>(
        store.db
          .prepare(
            "SELECT thread_id AS threadId FROM subscriptions WHERE task_id = ?",
          )
          .all(id),
      ),
      operations: rows<{ id: string }>(
        store.db
          .prepare(
            "SELECT id FROM operations WHERE task_id = ? ORDER BY created_at",
          )
          .all(id),
      ).map((r) => store.operations.get(r.id)),
      deliveries: [...deliveryIds].flatMap((deliveryId) => {
        const delivery = store.deliveries.get(deliveryId!);
        return delivery ? [delivery] : [];
      }),
      subtasks: store.tasks.listChildren(id),
      sandbox: store.sandboxes.findLatestByTask(id),
    };
  }

  private tokenTotals(): {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  } {
    const totals = this.app.store.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS inp,
                COALESCE(SUM(output_tokens), 0) AS outp
         FROM runs`,
      )
      .get() as { inp: number; outp: number };
    const inputTokens = Number(totals?.inp ?? 0);
    const outputTokens = Number(totals?.outp ?? 0);
    // Estimate cost per owner using configured model pricing when available.
    const perOwner = rows<{ owner: string; inp: number; outp: number }>(
      this.app.store.db
        .prepare(
          `SELECT s.owner,
                  COALESCE(SUM(r.input_tokens), 0) AS inp,
                  COALESCE(SUM(r.output_tokens), 0) AS outp
           FROM sessions s
           JOIN runs r ON r.session_id = s.id
           GROUP BY s.owner`,
        )
        .all(),
    );
    let estimatedCostUsd = 0;
    for (const row of perOwner) {
      try {
        const cfg = this.resolveOwnerPricing(row.owner);
        if (!cfg) continue;
        estimatedCostUsd +=
          (Number(row.inp) / 1_000_000) * (cfg.inputCostPer1M ?? 0) +
          (Number(row.outp) / 1_000_000) * (cfg.outputCostPer1M ?? 0);
      } catch {
        /* unconfigured provider */
      }
    }
    return {
      inputTokens,
      outputTokens,
      estimatedCostUsd: Math.round(estimatedCostUsd * 1_000_000) / 1_000_000,
    };
  }

  private resolveOwnerPricing(owner: string) {
    if (owner === "router" || owner === "watchdog") {
      return this.app.settings.resolve("router");
    }
    const task = this.app.store.tasks.get(owner);
    if (!task) return null;
    return task.definition.modelSelection
      ? this.app.settings.resolveSelection(task.definition.modelSelection)
      : this.app.settings.resolve("agent", task.definition.model);
  }

  metrics() {
    const { store } = this.app;
    const allTasks = store.tasks.list();
    const mcpStatus = this.app.mcp.status();
    const schedules = store.schedules.list();
    const byTask = rows<{
      taskId: string;
      inputTokens: number;
      outputTokens: number;
      runs: number;
    }>(
      store.db
        .prepare(
          `SELECT s.owner AS taskId,
                  COALESCE(SUM(r.input_tokens), 0) AS inputTokens,
                  COALESCE(SUM(r.output_tokens), 0) AS outputTokens,
                  COUNT(r.id) AS runs
           FROM sessions s
           JOIN runs r ON r.session_id = s.id
           GROUP BY s.owner
           ORDER BY (COALESCE(SUM(r.input_tokens), 0) + COALESCE(SUM(r.output_tokens), 0)) DESC
           LIMIT 20`,
        )
        .all(),
    );
    return {
      tokens: {
        ...this.tokenTotals(),
        byOwner: byTask,
      },
      tasks: {
        total: allTasks.length,
        active: allTasks.filter((t) => t.status === "active").length,
        waiting: allTasks.filter((t) => t.status === "waiting").length,
        pending: allTasks.filter((t) => t.status === "pending").length,
        completed: allTasks.filter((t) => t.status === "completed").length,
        failed: allTasks.filter((t) => t.status === "failed").length,
        cancelled: allTasks.filter((t) => t.status === "cancelled").length,
        subtasks: allTasks.filter((t) => !!t.parentTaskId).length,
      },
      mcp: {
        configured: mcpStatus.length,
        connected: mcpStatus.filter((s) => s.state === "connected").length,
        tools: mcpStatus.reduce((sum, s) => sum + s.tools.length, 0),
        servers: mcpStatus,
      },
      schedules: {
        total: schedules.length,
        enabled: schedules.filter((s) => s.enabled).length,
      },
      repositories: {
        total: store.repositories.list().length,
      },
      retention: {
        config: this.app.config.retention,
        lastReport: this.app.retention.latestReport,
      },
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Console conversation timeline: user messages (console triggers) and
   * Router replies (console deliveries) merged in chronological order,
   * with the tasks each user message spawned for inline chips.
   */
  chat(offset = 0, limit = 100) {
    const { store } = this.app;
    const entries: {
      id: string;
      role: "user" | "assistant";
      text: string;
      createdAt: string;
      status: string;
      routing?: string | null;
      tasks: { id: string; status: string; definition: string; objective: string }[];
    }[] = [];

    const triggers = rows<{
      id: string;
      routing: string | null;
      preview: string;
      payload_ref: string;
      status: string;
      created_at: string;
    }>(
      store.db
        .prepare(
          `SELECT id, preview, payload_ref, status, created_at,
             (SELECT i.status FROM inbox i WHERE i.trigger_id = triggers.id AND i.target = 'router') AS routing
           FROM triggers
           WHERE source = 'console' ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
        )
        .all(limit, offset),
    );
    for (const t of triggers) {
      let text = t.preview;
      try {
        const payload = JSON.parse(
          readFileSync(join(this.app.paths.root, t.payload_ref), "utf8"),
        ) as { text?: string };
        if (payload.text) text = payload.text;
      } catch {
        /* fall back to the preview */
      }
      const tasks = rows<{
        id: string;
        status: string;
        objective: string;
        definition: string;
      }>(
        store.db
          .prepare(
            "SELECT id, status, objective, definition FROM tasks WHERE origin_trigger_id = ? ORDER BY created_at",
          )
          .all(t.id),
      ).map((task) => ({
        id: task.id,
        status: task.status,
        objective: task.objective,
        definition: (JSON.parse(task.definition) as { id?: string }).id ?? "—",
      }));
      entries.push({
        id: t.id,
        role: "user",
        text,
        createdAt: t.created_at,
        status: t.status,
        routing: t.routing,
        tasks,
      });
    }

    const since = entries.length ? entries[entries.length - 1]!.createdAt : "";
    const deliveries = rows<{
      id: string;
      content: string;
      status: string;
      created_at: string;
    }>(
      store.db
        .prepare(
          `SELECT id, content, status, created_at FROM deliveries
           WHERE channel = 'console' AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(since, limit),
    );
    for (const d of deliveries) {
      entries.push({
        id: d.id,
        role: "assistant",
        text: d.content,
        createdAt: d.created_at,
        status: d.status,
        tasks: [],
      });
    }

    entries.sort((a, b) =>
      a.createdAt === b.createdAt
        ? a.id < b.id
          ? -1
          : 1
        : a.createdAt < b.createdAt
          ? -1
          : 1,
    );
    const routerSession = store.sessions.getByOwner("router");
    return {
      entries,
      routerActive:
        (routerSession
          ? store.runs.findActive(routerSession.id) !== null
          : false) || store.inbox.listPending("router").length > 0,
    };
  }

  deliveryIssues(offset = 0) {
    const { db } = this.app.store;
    return rows<{
      id: string; channel: string; target: string; status: string;
      content: string; updatedAt: string; lastError: string | null;
    }>(db.prepare(
      `SELECT id, channel, target, status, content, updated_at AS updatedAt, last_error AS lastError
       FROM deliveries WHERE status IN ('unknown','failed')
       ORDER BY updated_at DESC, rowid DESC LIMIT 50 OFFSET ?`,
    ).all(offset)).map(d => ({
      ...d, lastError: d.lastError && this.app.settings.redact(d.lastError),
    }));
  }

  messages(source?: string, offset = 0, search = "") {
    const { store } = this.app;
    const where = ["source != 'system'"];
    const params: string[] = [];
    if (source) {
      where.push("source = ?");
      params.push(source);
    }
    if (search.trim()) {
      where.push(`(instr(lower(preview), ?) OR instr(lower(actor_id), ?) OR
        instr(lower(thread_id), ?) OR instr(lower(external_id), ?) OR instr(lower(id), ?))`);
      params.push(...Array<string>(5).fill(search.trim().toLowerCase()));
    }
    const scope = `FROM triggers WHERE ${where.join(" AND ")}`;
    const page = rows<Trigger>(store.db.prepare(
      `SELECT id, source, external_id AS externalId, thread_id AS threadId, actor_id AS actorId,
        payload_ref AS payloadRef, preview, status, created_at AS createdAt
       ${scope} ORDER BY created_at DESC, rowid DESC LIMIT 100 OFFSET ?`,
    ).all(...params, offset));
    const total = Number(store.db.prepare(`SELECT COUNT(*) AS n ${scope}`).get(...params)?.n ?? 0);
    const routes = store.db.prepare(
      `SELECT target, status, mode, run_id AS runId FROM inbox
       WHERE trigger_id = ? ORDER BY created_at, rowid`,
    );
    // Threads can be reused. Match platform replies by idempotency key and
    // submitted results by the actual execution run, never by timestamp.
    const replies = store.db.prepare(
      `SELECT id, status, created_at AS createdAt,
              substr(idempotency_key, 1, instr(idempotency_key, ':') - 1) AS kind
       FROM deliveries WHERE idempotency_key IN ('reply:' || :trigger, 'error:' || :trigger, 'receipt:' || :trigger)
       UNION ALL
       SELECT d.id, d.status, d.created_at, 'result'
       FROM inbox i
       JOIN sessions s ON s.owner = i.target
       JOIN tool_actions a ON a.run_id = i.run_id AND a.session_id = s.id
       JOIN deliveries d ON d.id = json_extract(a.result, '$.deliveryId')
       WHERE i.trigger_id = :trigger AND i.mode = 'execute' AND a.tool = 'submit_result'
         AND d.target = :target
       ORDER BY createdAt`,
    );
    return {
      total,
      messages: page.map(t => ({
        ...t,
        routes: rows<{ target: string; status: string; mode: string; runId: string | null }>(routes.all(t.id)),
        replies: rows<{ id: string; status: string; kind: string; createdAt: string }>(
          replies.all({ ":trigger": t.id, ":target": t.threadId ?? t.id }),
        ),
      })),
    };
  }
}

function routerModelLabel(app: App): string {
  const selected = app.settings.routing.router;
  return selected
    ? `${selected.providerId} / ${selected.model}`
    : app.config.models.router;
}
