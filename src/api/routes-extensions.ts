import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { App } from "../app.js";
import { HttpError } from "../channels/http.js";
import { parseCron, nextRunAt } from "../schedule/cron.js";
import type { ConsoleView } from "./console-view.js";

type JsonResponder = (
  res: ServerResponse,
  status: number,
  body: unknown,
) => void;
type JsonReader = (req: IncomingMessage) => Promise<Record<string, unknown>>;

const RepoInput = z.object({
  name: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(2000),
  defaultBranch: z.string().trim().min(1).max(120).default("main"),
  authMode: z.enum(["none", "token", "ssh"]).default("none"),
  secret: z.string().max(16_384).optional(),
});

const ScheduleInput = z.object({
  notifyThread: z.string().min(1).max(512).nullable().optional(),
  cron: z.string().trim().min(1).max(100),
  objective: z.string().trim().min(1).max(4000),
  enabled: z.boolean().default(true),
  definition: z.string().trim().max(60).nullable().optional(),
  repoId: z.string().trim().max(60).nullable().optional(),
});

// Accept assignments from an older console during a rolling upgrade.
export function withAgentIds(input: Record<string, unknown>) {
  return "workerIds" in input && !("agentIds" in input)
    ? { ...input, agentIds: input.workerIds }
    : input;
}

const McpServerInput = z.object({
  agentIds: z.array(z.string().min(1)).optional(),
  name: z.string().trim().min(1).max(100),
  transport: z.enum(["stdio", "http"]),
  enabled: z.boolean().default(true),
  command: z.string().trim().max(500).optional(),
  args: z.array(z.string().max(1000)).max(64).default([]),
  env: z.record(z.string(), z.string()).default({}),
  url: z.string().trim().max(2000).optional(),
  headers: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
  allowedTools: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
});

// Editors list active agents only. Removing a service also revokes dormant
// references so a future connection with the same ID cannot inherit them.
export function assignCapability(
  app: App, field: "skills" | "mcpServers", id: string,
  agentIds: string[], removing = false,
) {
  const requested = new Set(agentIds);
  for (const { spec, active } of app.store.catalog.listDefinitions()) {
    if (!active && !removing) continue;
    const grant = requested.delete(spec.id);
    const current = spec[field] ?? [];
    if (current.includes(id) === grant) continue;
    const next = grant ? [...current, id] : current.filter((value) => value !== id);
    const limit = field === "skills" ? 40 : 20;
    if (next.length > limit) throw new HttpError(400, spec.id + " exceeds the limit for " + field);
    const tools = field === "skills" && grant && !spec.tools.includes("_skill")
      ? [...spec.tools, "_skill"] : spec.tools;
    app.store.catalog.upsertDefinition({ ...spec, [field]: next, tools }, active);
  }
  if (requested.size) throw new HttpError(400, "Unknown or inactive agent");
}

/**
 * Modular route handler for Phase 1 & Phase 2 extensions:
 * - /api/repos (Git repository registry & sync)
 * - /api/schedules (DB-backed cron schedules CRUD + Run Now)
 * - /api/mcp/servers (MCP server CRUD + probe + reconnect)
 * - /api/metrics & /api/system/gc (Observability, cost & retention GC)
 *
 * Returns true if the request was handled.
 */
export async function handleExtensionRoutes(ctx: {
  app: App;
  view: ConsoleView;
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  json: JsonResponder;
  readJson: JsonReader;
}): Promise<boolean> {
  const { app, view, req, res, path, json, readJson } = ctx;
  const method = req.method ?? "GET";

  // --- Metrics & Retention GC ---
  if (method === "GET" && path === "/api/metrics") {
    json(res, 200, view.metrics());
    return true;
  }
  if (method === "POST" && path === "/api/system/gc") {
    const report = app.retention.runOnce();
    json(res, 200, report);
    return true;
  }

  if (method === "GET" && /^\/api\/tasks\/[^/]+\/changes$/.test(path)) {
    const task = app.store.tasks.get(path.split("/")[3]!);
    if (!task?.repoId) throw new HttpError(404, "No repository workspace for this task");
    const base = task.metadata?.baseCommit;
    try {
      const result = await app.workspaces.changes(task.workspacePath,
        typeof base === "string" && /^[a-f0-9]{40,64}$/.test(base) ? base : "HEAD");
      json(res, 200, result);
    } catch {
      throw new HttpError(409, "Workspace unavailable or diff exceeds the 1 MiB preview limit");
    }
    return true;
  }

  // --- Git Repositories ---
  if (method === "GET" && path === "/api/repos") {
    const repos = app.store.repositories.list().map((r) => ({
      ...r,
      secretConfigured: app.settings.hasRepoSecret(r.id),
    }));
    json(res, 200, { repositories: repos });
    return true;
  }
  if (method === "PUT" && /^\/api\/repos\/[a-zA-Z0-9_-]{1,60}$/.test(path)) {
    const id = path.split("/")[3]!;
    const body = RepoInput.parse(await readJson(req));
    if (body.secret !== undefined && body.secret !== "") {
      app.settings.setRepoSecret(id, body.secret);
    } else if (body.authMode === "none") {
      app.settings.deleteRepoSecret(id);
    }
    const repo = app.store.repositories.upsert({
      id,
      name: body.name,
      url: body.url,
      defaultBranch: body.defaultBranch,
      authMode: body.authMode,
      secretRef: body.authMode === "none" ? null : id,
      cachePath: app.paths.repoCache(id),
    });
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Repository ${id} saved`,
    });
    json(res, 200, {
      repository: {
        ...repo,
        secretConfigured: app.settings.hasRepoSecret(repo.id),
      },
    });
    return true;
  }
  if (method === "DELETE" && /^\/api\/repos\/[a-zA-Z0-9_-]{1,60}$/.test(path)) {
    const id = path.split("/")[3]!;
    const ok = app.store.repositories.delete(id);
    if (!ok) {
      json(res, 404, { error: "Repository not found" });
      return true;
    }
    app.settings.deleteRepoSecret(id);
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Repository ${id} deleted`,
    });
    json(res, 200, { ok: true });
    return true;
  }
  if (
    method === "POST" &&
    /^\/api\/repos\/[a-zA-Z0-9_-]{1,60}\/sync$/.test(path)
  ) {
    const id = path.split("/")[3]!;
    const repo = app.store.repositories.get(id);
    if (!repo) throw new HttpError(404, "Repository not found");
    const secret = app.settings.getRepoSecret(id);
    const auth =
      secret && repo.authMode === "ssh"
        ? { sshKey: secret }
        : secret && repo.authMode === "token"
          ? { token: secret }
          : undefined;
    const started = Date.now();
    const cachePath = await app.workspaces.withRepoLock(repo.id, () =>
      app.workspaces.syncRepoCache(repo, auth),
    );
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Repository ${id} synced`,
    });
    json(res, 200, { ok: true, cachePath, latencyMs: Date.now() - started });
    return true;
  }

  // --- Schedules ---
  if (method === "GET" && path === "/api/schedules") {
    const now = new Date();
    const schedules = app.store.schedules.list().map((row) => ({
      ...row,
      nextRunAt: row.enabled ? nextRunAt(parseCron(row.cron), now)?.toISOString() ?? null : null,
      history: app.store.schedules.history(row.id),
    }));
    const targets = app.store.db.prepare(`SELECT id, source FROM threads WHERE
      source IN ('feishu','discord','telegram') AND status='active'
      ORDER BY updated_at DESC LIMIT 100`).all();
    json(res, 200, { schedules, targets, ready: app.agentMode === "llm" });
    return true;
  }
  if (
    method === "PUT" &&
    /^\/api\/schedules\/[a-zA-Z0-9_-]{1,60}$/.test(path)
  ) {
    const id = path.split("/")[3]!;
    const body = ScheduleInput.parse(await readJson(req));
    try {
      parseCron(body.cron);
    } catch (err) {
      throw new HttpError(
        400,
        err instanceof Error ? err.message : "Invalid cron expression",
      );
    }
    if (body.definition && !app.store.catalog.listActiveDefinitions().some((d) => d.id === body.definition)) {
      throw new HttpError(400, `Unknown agent definition: ${body.definition}`);
    }
    if (body.repoId && !app.store.repositories.get(body.repoId)) {
      throw new HttpError(400, `Unknown repository: ${body.repoId}`);
    }
    if (body.notifyThread) {
      const thread = app.store.threads.get(body.notifyThread);
      if (!thread || thread.status !== "active" ||
          !["feishu", "discord", "telegram"].includes(thread.source))
        throw new HttpError(400, "Choose an active notification conversation");
    }
    const schedule = app.store.schedules.upsert({
      notifyThread: body.notifyThread ?? null,
      id,
      cron: body.cron,
      objective: body.objective,
      enabled: body.enabled,
      definition: body.definition ?? null,
      repoId: body.repoId ?? null,
      source: "db",
    });
    app.scheduler.reload();
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Schedule ${id} saved`,
    });
    json(res, 200, { schedule, schedules: app.store.schedules.list() });
    return true;
  }
  if (
    method === "DELETE" &&
    /^\/api\/schedules\/[a-zA-Z0-9_-]{1,60}$/.test(path)
  ) {
    const id = path.split("/")[3]!;
    if (!app.store.schedules.delete(id)) {
      json(res, 404, { error: "Schedule not found" });
      return true;
    }
    app.scheduler.reload();
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `Schedule ${id} deleted`,
    });
    json(res, 200, { ok: true, schedules: app.store.schedules.list() });
    return true;
  }
  if (
    method === "POST" &&
    /^\/api\/schedules\/[a-zA-Z0-9_-]{1,60}\/run$/.test(path)
  ) {
    const id = path.split("/")[3]!;
    if (app.agentMode === "unconfigured") throw new HttpError(409, "Configure a model first");
    if (app.store.schedules.hasOpenRun(id)) throw new HttpError(409, "Previous run is still open");
    const ok = app.scheduler.triggerNow(id);
    if (!ok) {
      json(res, 404, { error: "Schedule not found" });
      return true;
    }
    void app.pump();
    json(res, 200, { ok: true });
    return true;
  }

  // --- MCP Servers ---
  if (method === "GET" && path === "/api/mcp/servers") {
    json(res, 200, {
      servers: app.settings.snapshot().mcpServers,
      status: app.mcp.status(),
    });
    return true;
  }
  if (
    method === "PUT" &&
    /^\/api\/mcp\/servers\/[a-zA-Z0-9_-]{1,60}$/.test(path)
  ) {
    const id = path.split("/")[4]!;
    const { agentIds, ...body } = McpServerInput.parse(withAgentIds(await readJson(req)));
    app.store.transaction(() => {
      if (agentIds) assignCapability(app, "mcpServers", id, agentIds);
      app.settings.saveMcpServer({ id, ...body });
    });
    app.mcp.reconcile();
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `MCP server ${id} saved`,
    });
    json(res, 200, {
      servers: app.settings.snapshot().mcpServers,
      status: app.mcp.status(),
    });
    return true;
  }
  if (
    method === "DELETE" &&
    /^\/api\/mcp\/servers\/[a-zA-Z0-9_-]{1,60}$/.test(path)
  ) {
    const id = path.split("/")[4]!;
    app.store.transaction(() => {
      assignCapability(app, "mcpServers", id, [], true);
      app.settings.deleteMcpServer(id);
    });
    app.mcp.reconcile();
    app.events.emit({
      scope: "system",
      kind: "settings",
      summary: `MCP server ${id} deleted`,
    });
    json(res, 200, {
      ok: true,
      servers: app.settings.snapshot().mcpServers,
      status: app.mcp.status(),
    });
    return true;
  }
  if (
    method === "POST" &&
    /^\/api\/mcp\/servers\/[a-zA-Z0-9_-]{1,60}\/(test|reconnect)$/.test(path)
  ) {
    const [, , , , id, action] = path.split("/");
    await readJson(req);
    if (action === "reconnect") {
      await app.mcp.reconnect(id!);
      json(res, 200, { status: app.mcp.status().find((s) => s.id === id) });
      return true;
    }
    const result = await app.mcp.testServer(id!);
    json(res, 200, result);
    return true;
  }

  return false;
}
