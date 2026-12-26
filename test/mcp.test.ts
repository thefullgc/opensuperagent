import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { mcpCommand } from "../src/worker/mcp-command.js";
import { PolicyDeniedError } from "../src/runtime/hooks.js";
import { temporaryApp, httpServer, jsonBody } from "./helpers/harness.js";

const STDIO_SERVER_SCRIPT = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture-stdio", version: "1.0.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "echo", description: "Echo input", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
          { name: "secret_admin", description: "Blocked by allowlist", inputSchema: { type: "object" } }
        ]
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: "echo:" + (msg.params?.arguments?.text ?? "") + "|env:" + (process.env.FIXTURE_TAG ?? "") }]
      }
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }) + "\\n");
});
`;

describe("Phase 2 native MCP integration", () => {
  it("connects to stdio MCP servers, enforces allowedTools and Worker scope, honors PolicyGate, and supports idempotent _mcp CLI calls", async () => {
    const h = temporaryApp();
    await h.api.start();
    try {
      const serverScript = join(h.dir, "mcp-stdio-fixture.mjs");
      writeFileSync(serverScript, STDIO_SERVER_SCRIPT);

      const put = await fetch(`${h.api.url}/api/mcp/servers/fixture_stdio`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Fixture Stdio MCP",
          transport: "stdio",
          enabled: true,
          command: process.execPath,
          args: [serverScript],
          env: { FIXTURE_TAG: "secret-tag-1234" },
          allowedTools: ["echo"],
        }),
      });
      assert.equal(put.status, 200);

      // Probe via REST API
      const probeRes = await fetch(
        `${h.api.url}/api/mcp/servers/fixture_stdio/test`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      );
      assert.equal(probeRes.status, 200);
      const probe = (await probeRes.json()) as {
        ok: boolean;
        tools: { name: string }[];
      };
      assert.equal(probe.ok, true);
      assert.deepEqual(
        probe.tools.map((t) => t.name),
        ["echo"],
        "allowedTools must filter out secret_admin",
      );

      // Worker CLI `_mcp` command execution + idempotency
      const session = h.app.sessions.ensureSession("task_mcp_test");
      const cmd = mcpCommand({
        mcp: h.app.mcp,
        store: h.app.store,
        taskId: "task_mcp_test",
        actorId: "owner",
        sessionId: session.id,
        runId: () => "run_mcp_1",
        allowedServerIds: ["fixture_stdio"],
      });

      const listParams = cmd.parseArguments!(["list"]);
      const listRes = await cmd.execute("call-list-1", listParams);
      assert.ok(JSON.stringify(listRes.details).includes("echo"));

      const callParams = cmd.parseArguments!([
        "call",
        "--server",
        "fixture_stdio",
        "--tool",
        "echo",
        "--json",
        '{"text":"hello"}',
      ]);
      const callRes = await cmd.execute("call-echo-1", callParams);
      assert.ok(
        JSON.stringify(callRes.details).includes("echo:hello|env:secret-tag-1234"),
      );

      // Replay with same toolCallId returns cached tool_actions result.
      const replayRes = await cmd.execute("call-echo-1", callParams);
      assert.deepEqual(replayRes.details, callRes.details);

      // Tool outside allowlist is rejected.
      await assert.rejects(
        () =>
          h.app.mcp.callTool({
            serverId: "fixture_stdio",
            toolName: "secret_admin",
            args: {},
            allowedServerIds: ["fixture_stdio"],
          }),
        /allowlist/,
      );

      // Server outside Worker's allowedServerIds is rejected.
      await assert.rejects(
        () =>
          h.app.mcp.callTool({
            serverId: "fixture_stdio",
            toolName: "echo",
            args: {},
            allowedServerIds: ["other_server"],
          }),
        /not permitted/,
      );

      // PolicyGate hook can block calls cleanly (extensibility seam for approvals/RBAC).
      h.app.hooks.policy = {
        evaluate: () => ({
          decision: "require_approval",
          reason: "needs owner approval",
        }),
      };
      await assert.rejects(
        () =>
          h.app.mcp.callTool({
            serverId: "fixture_stdio",
            toolName: "echo",
            args: { text: "blocked" },
            allowedServerIds: ["fixture_stdio"],
            taskId: "task_mcp_test",
          }),
        (err) => err instanceof PolicyDeniedError && err.decision.decision === "require_approval",
      );
      assert.ok(
        h.app.events
          .list("task_mcp_test")
          .some((e) => e.kind === "audit" && e.summary.includes("approval_required")),
      );
    } finally {
      await h.close();
    }
  });

  it("connects to Streamable HTTP MCP servers supporting JSON and SSE responses plus Mcp-Session-Id", async () => {
    let seenSessionHeader: string | null = null;
    const remote = await httpServer(async (req, res) => {
      const body = await jsonBody(req);
      if (req.headers["mcp-session-id"]) {
        seenSessionHeader = String(req.headers["mcp-session-id"]);
      }
      if (body.method === "initialize") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Mcp-Session-Id": "sess-42",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {} },
          }),
        );
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "lookup", description: "Lookup record" }] },
          })}\n\n`,
        );
        return;
      }
      if (body.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: `found:${body.params?.arguments?.id}` }],
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });

    const h = temporaryApp();
    try {
      h.app.settings.saveMcpServer({
        id: "http_mcp",
        name: "HTTP MCP",
        transport: "http",
        enabled: true,
        url: `${remote.url}/mcp`,
        headers: { Authorization: "Bearer super-secret-mcp-token" },
      });
      const result = await h.app.mcp.callTool({
        serverId: "http_mcp",
        toolName: "lookup",
        args: { id: "ISSUE-99" },
        allowedServerIds: ["http_mcp"],
      });
      assert.equal(seenSessionHeader, "sess-42");
      assert.deepEqual(result.content, [{ type: "text", text: "found:ISSUE-99" }]);
      // Secret header values must be masked in snapshot() and redacted in redact().
      const snap = h.app.settings.snapshot().mcpServers.find((s) => s.id === "http_mcp")!;
      assert.deepEqual(snap.headerKeys, ["Authorization"]);
      assert.equal(
        h.app.settings.redact("leak Bearer super-secret-mcp-token here"),
        "leak [REDACTED] here",
      );
    } finally {
      await h.close();
      await remote.close();
    }
  });
});
