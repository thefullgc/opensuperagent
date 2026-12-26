import type { EventBus } from "../events/bus.js";
import type { SettingsStore, McpServerConfig } from "../settings/store.js";
import { enforcePolicy, type RuntimeHooks } from "../runtime/hooks.js";
import { StdioMcpTransport } from "./transport-stdio.js";
import { HttpMcpTransport } from "./transport-http.js";
import type {
  McpCallResult,
  McpServerStatus,
  McpToolInfo,
  McpTransport,
} from "./types.js";

interface ManagedServer {
  key: string;
  config: McpServerConfig;
  transport: McpTransport;
  tools: McpToolInfo[];
  lastError: string | null;
  lastConnectedAt: string | null;
  connecting: Promise<void> | null;
}

/**
 * Manages configured MCP server connections, tool discovery, per-Worker
 * access isolation, allowlist filtering, and PolicyGate / AuditSink hooks.
 */
export class McpManager {
  private readonly servers = new Map<string, ManagedServer>();

  constructor(
    private readonly settings: SettingsStore,
    private readonly events: EventBus,
    private readonly hooks?: RuntimeHooks,
  ) {}

  /** Summarize configured services without opening transports or exposing credentials. */
  labels(): ReadonlyMap<string, string> {
    const labels = new Map<string, string>();
    for (const server of this.settings.mcpServers) {
      if (!server.enabled) continue;
      const tools = server.allowedTools.length ? server.allowedTools :
        this.servers.get(server.id)?.tools.map(tool => tool.name) ?? [];
      const preview = tools.slice(0, 10).join(", ").slice(0, 240);
      labels.set(server.id, server.id + " (" + server.name + ")" +
        (preview ? " tools: " + preview : ""));
    }
    return labels;
  }

  /** Reconcile live transports with SettingsStore; connections are established lazily on use or test. */
  reconcile(): void {
    const want = new Map<string, { key: string; config: McpServerConfig }>();
    for (const cfg of this.settings.mcpServers) {
      if (!cfg.enabled) continue;
      const key = JSON.stringify(cfg);
      want.set(cfg.id, { key, config: cfg });
    }
    for (const [id, entry] of [...this.servers]) {
      if (want.get(id)?.key !== entry.key) {
        this.servers.delete(id);
        void entry.transport.close();
      }
    }
    for (const [id, { key, config }] of want) {
      if (this.servers.has(id)) continue;
      const transport: McpTransport =
        config.transport === "stdio"
          ? new StdioMcpTransport(config)
          : new HttpMcpTransport(config);
      this.servers.set(id, {
        key,
        config,
        transport,
        tools: [],
        lastError: null,
        lastConnectedAt: null,
        connecting: null,
      });
    }
  }

  private async ensureReady(
    serverId: string,
    signal?: AbortSignal,
  ): Promise<ManagedServer> {
    this.reconcile();
    const entry = this.servers.get(serverId);
    if (!entry) {
      throw new Error(`MCP server "${serverId}" is not configured or disabled`);
    }
    if (!entry.connecting && entry.transport.isConnected() && entry.lastConnectedAt) {
      return entry;
    }
    if (!entry.connecting) {
      entry.connecting = (async () => {
        try {
          await entry.transport.connect(signal);
          const allTools = await entry.transport.listTools(signal);
          entry.tools = filterTools(allTools, entry.config.allowedTools);
          entry.lastError = null;
          entry.lastConnectedAt = new Date().toISOString();
          this.events.emit({
            scope: "system",
            kind: "mcp",
            summary: `MCP server ${entry.config.id} connected (${entry.tools.length} tools)`,
            payload: { serverId: entry.config.id, toolCount: entry.tools.length },
          });
        } catch (err) {
          entry.lastConnectedAt = null;
          entry.tools = [];
          entry.lastError = this.settings.redact(
            err instanceof Error ? err.message : String(err),
          );
          this.events.emit({
            scope: "system",
            kind: "error",
            summary: `MCP server ${entry.config.id} failed: ${entry.lastError.slice(0, 200)}`,
            payload: { serverId: entry.config.id },
          });
          throw new Error(entry.lastError);
        } finally {
          entry.connecting = null;
        }
      })();
    }
    await entry.connecting;
    return entry;
  }

  async listToolsForWorker(
    allowedServerIds: readonly string[],
    filterServerId?: string,
    signal?: AbortSignal,
  ): Promise<
    { serverId: string; name: string; tools: McpToolInfo[]; error?: string }[]
  > {
    const ids = filterServerId
      ? allowedServerIds.filter((id) => id === filterServerId)
      : [...allowedServerIds];
    if (filterServerId && ids.length === 0) {
      throw new Error(
        `MCP server "${filterServerId}" is not permitted for this Worker`,
      );
    }
    const results: {
      serverId: string;
      name: string;
      tools: McpToolInfo[];
      error?: string;
    }[] = [];
    for (const id of ids) {
      const cfg = this.settings.mcpServer(id);
      if (!cfg || !cfg.enabled) {
        results.push({
          serverId: id,
          name: cfg?.name ?? id,
          tools: [],
          error: "disabled or not configured",
        });
        continue;
      }
      try {
        const entry = await this.ensureReady(id, signal);
        results.push({
          serverId: id,
          name: entry.config.name,
          tools: entry.tools,
        });
      } catch (err) {
        results.push({
          serverId: id,
          name: cfg.name,
          tools: [],
          error: this.settings.redact(
            err instanceof Error ? err.message : String(err),
          ),
        });
      }
    }
    return results;
  }

  async callTool(input: {
    serverId: string;
    toolName: string;
    args: Record<string, unknown>;
    allowedServerIds: readonly string[];
    taskId?: string;
    actorId?: string | null;
    signal?: AbortSignal;
  }): Promise<McpCallResult> {
    if (!input.allowedServerIds.includes(input.serverId)) {
      throw new Error(
        `MCP server "${input.serverId}" is not permitted for this Worker`,
      );
    }
    const entry = await this.ensureReady(input.serverId, input.signal);
    if (
      entry.config.allowedTools.length > 0 &&
      !entry.config.allowedTools.includes(input.toolName)
    ) {
      throw new Error(
        `Tool "${input.toolName}" is not in the allowlist for MCP server "${input.serverId}"`,
      );
    }

    await enforcePolicy(this.hooks, {
      kind: "mcp",
      action: "call_tool",
      taskId: input.taskId,
      actorId: input.actorId,
      target: `${input.serverId}/${input.toolName}`,
      args: input.args,
    });

    try {
      const result = await entry.transport.callTool(
        input.toolName,
        input.args,
        input.signal,
      );
      entry.lastError = null;
      this.hooks?.audit.record({
        kind: "mcp",
        action: "call_tool",
        taskId: input.taskId,
        actorId: input.actorId,
        target: `${input.serverId}/${input.toolName}`,
        outcome: result.isError ? "failed" : "succeeded",
      });
      return result;
    } catch (err) {
      const message = this.settings.redact(
        err instanceof Error ? err.message : String(err),
      );
      entry.lastError = message;
      this.hooks?.audit.record({
        kind: "mcp",
        action: "call_tool",
        taskId: input.taskId,
        actorId: input.actorId,
        target: `${input.serverId}/${input.toolName}`,
        outcome: "failed",
        detail: message,
      });
      throw new Error(message);
    }
  }

  async testServer(
    serverId: string,
  ): Promise<{ ok: true; tools: McpToolInfo[]; latencyMs: number }> {
    const started = Date.now();
    await this.reconnect(serverId);
    const entry = await this.ensureReady(serverId);
    return {
      ok: true,
      tools: entry.tools,
      latencyMs: Date.now() - started,
    };
  }

  async reconnect(serverId: string): Promise<void> {
    const existing = this.servers.get(serverId);
    if (existing) {
      this.servers.delete(serverId);
      await existing.transport.close();
    }
    this.reconcile();
  }

  status(): McpServerStatus[] {
    this.reconcile();
    return this.settings.mcpServers.map((cfg) => {
      const entry = this.servers.get(cfg.id);
      if (!cfg.enabled) {
        return {
          id: cfg.id,
          name: cfg.name,
          transport: cfg.transport,
          enabled: false,
          state: "disabled",
          tools: [],
          lastError: null,
          lastConnectedAt: null,
        };
      }
      return {
        id: cfg.id,
        name: cfg.name,
        transport: cfg.transport,
        enabled: true,
        state: entry?.transport.isConnected() && entry.lastConnectedAt && !entry.lastError
          ? "connected"
          : entry?.lastError
            ? "failed"
            : "idle",
        tools: entry?.tools ?? [],
        lastError: entry?.lastError ?? null,
        lastConnectedAt: entry?.lastConnectedAt ?? null,
      };
    });
  }

  async close(): Promise<void> {
    const closing = [...this.servers.values()].map((e) => e.transport.close());
    this.servers.clear();
    await Promise.allSettled(closing);
  }
}

function filterTools(
  tools: McpToolInfo[],
  allowed: readonly string[],
): McpToolInfo[] {
  if (allowed.length === 0) return tools;
  const set = new Set(allowed);
  return tools.filter((t) => set.has(t.name));
}
