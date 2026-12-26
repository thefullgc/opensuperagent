import { currentAppGrants } from "./capabilities.js";
import { parseArgs } from "node:util";
import type { CliCommandDefinition } from "@tomsun28/pizza/sdk";
import type { Store } from "../storage/index.js";
import type { McpManager } from "../mcp/manager.js";

export type ParsedMcpArgs =
  | { action: "list"; server?: string }
  | {
      action: "call";
      server: string;
      tool: string;
      args: Record<string, unknown>;
    };

function parseMcpArgs(args: string[], heredoc?: string): ParsedMcpArgs {
  const [sub, ...rest] = args;
  if (sub === "list") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        server: { type: "string" },
      },
    });
    return { action: "list", server: values.server };
  }
  if (sub === "call") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        server: { type: "string" },
        tool: { type: "string" },
        json: { type: "string" },
      },
    });
    if (!values.server || !values.tool) {
      throw new Error("_mcp call requires --server ID --tool NAME");
    }
    const rawJson = heredoc ?? values.json;
    let parsedArgs: Record<string, unknown> = {};
    if (rawJson !== undefined && rawJson.trim() !== "") {
      const value = JSON.parse(rawJson);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("_mcp call --json must be a JSON object");
      }
      parsedArgs = value as Record<string, unknown>;
    }
    return {
      action: "call",
      server: values.server,
      tool: values.tool,
      args: parsedArgs,
    };
  }
  throw new Error(
    "_mcp requires subcommand 'list' or 'call'. Run `_mcp --help` for usage.",
  );
}

export function mcpSpec(allowedServerIds: readonly string[]) {
  return {
    name: "_mcp",
    description:
      "Inspect and invoke tools on MCP servers mounted to this Worker.",
    help: [
      "_mcp list [--server ID]",
      "_mcp call --server ID --tool NAME [--json '<JSON object>']",
      'Or with heredoc: _mcp call --server ID --tool NAME <<\'ARGS\'\n{"query":"..."}\nARGS',
      `Mounted MCP servers: ${allowedServerIds.join(", ") || "(none)"}`,
    ].join("\n"),
    parseArguments: parseMcpArgs,
  };
}

/**
 * Native Pizza CLI command `_mcp` giving a Worker scoped access to its mounted
 * MCP servers. Calls are idempotent per (session_id, tool_call_id).
 */
export function mcpCommand(input: {
  mcp: McpManager;
  store: Store;
  taskId: string;
  actorId?: string | null;
  sessionId: string;
  runId: () => string;
  allowedServerIds: readonly string[];
}) {
  return {
    ...mcpSpec(input.allowedServerIds),
    async execute(
      toolCallId: string,
      params: ParsedMcpArgs,
      signal?: AbortSignal,
    ) {
      signal?.throwIfAborted();
      const task = input.store.tasks.get(input.taskId);
      const allowed = task
        ? currentAppGrants(input.store, task.definition)
        : input.allowedServerIds;
      const allowedServerIds = input.allowedServerIds.filter((id) =>
        allowed.includes(id),
      );
      if (params.server && !allowedServerIds.includes(params.server))
        throw new Error("MCP server is not permitted for this Worker");
      if (params.action === "list") {
        const servers = await input.mcp.listToolsForWorker(
          allowedServerIds,
          params.server,
          signal,
        );
        return {
          details: { result: servers },
          content: [{ type: "text", text: JSON.stringify(servers, null, 2) }],
        };
      }

      const existing = input.store.toolActions.get(input.sessionId, toolCallId);
      if (existing) {
        if (existing.tool !== "mcp:" + params.server + "/" + params.tool)
          throw new Error("Tool call ID already used for another command");
        return {
          details: { result: existing.result },
          content: [{ type: "text", text: JSON.stringify(existing.result) }],
        };
      }

      const result = await input.mcp.callTool({
        serverId: params.server,
        toolName: params.tool,
        args: params.args,
        allowedServerIds,
        taskId: input.taskId,
        actorId: input.actorId,
        signal,
      });

      input.store.toolActions.recordOrGet({
        sessionId: input.sessionId,
        toolCallId,
        runId: input.runId(),
        tool: `mcp:${params.server}/${params.tool}`,
        result,
      });

      return {
        details: { result },
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    },
  } satisfies CliCommandDefinition<ParsedMcpArgs>;
}
