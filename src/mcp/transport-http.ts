import type { McpServerConfig } from "../settings/store.js";
import {
  MCP_CLIENT_INFO,
  MCP_PROTOCOL_VERSION,
  type JsonRpcResponse,
  type McpCallResult,
  type McpToolInfo,
  type McpTransport,
} from "./types.js";

/**
 * Zero-dependency MCP Streamable HTTP transport (JSON-RPC 2.0 over POST,
 * supporting both `application/json` and `text/event-stream` responses plus
 * `Mcp-Session-Id` session continuity).
 */
export class HttpMcpTransport implements McpTransport {
  private connected = false;
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(private readonly config: McpServerConfig) {}

  isConnected(): boolean {
    return this.connected;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.connected) return;
    if (!this.config.url) {
      throw new Error(`MCP server ${this.config.id} has no URL configured`);
    }
    await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
      signal,
    );
    await this.notify("notifications/initialized", {}, signal);
    this.connected = true;
  }

  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    if (!this.connected) await this.connect(signal);
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = (await this.request(
        "tools/list",
        cursor ? { cursor } : {},
        signal,
      )) as { tools?: McpToolInfo[]; nextCursor?: string } | undefined;
      if (Array.isArray(res?.tools)) {
        for (const t of res.tools) {
          if (t && typeof t.name === "string") {
            tools.push({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            });
          }
        }
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    if (!this.connected) await this.connect(signal);
    const res = (await this.request(
      "tools/call",
      { name, arguments: args },
      signal,
    )) as McpCallResult | undefined;
    return {
      content: Array.isArray(res?.content) ? res.content : [],
      ...(res?.structuredContent !== undefined
        ? { structuredContent: res.structuredContent }
        : {}),
      ...(res?.isError ? { isError: true } : {}),
    };
  }

  async close(): Promise<void> {
    const sid = this.sessionId;
    this.connected = false;
    this.sessionId = null;
    if (!sid || !this.config.url) return;
    try {
      await fetch(this.config.url, {
        method: "DELETE",
        headers: {
          ...this.config.headers,
          "Mcp-Session-Id": sid,
        },
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      /* best effort */
    }
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.config.headers,
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }
    return headers;
  }

  private combinedSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.config.timeoutMs ?? 30_000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  private async notify(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.config.url) return;
    try {
      await fetch(this.config.url, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", method, params }),
        signal: this.combinedSignal(signal),
      });
    } catch {
      /* notifications are best effort */
    }
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.config.url) {
      throw new Error(`MCP server ${this.config.id} has no URL configured`);
    }
    const id = this.nextId++;
    const session = this.sessionId;
    const response = await fetch(this.config.url, {
      method: "POST",
      headers: this.buildHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: this.combinedSignal(signal),
    });

    if (!response.ok) {
      // Invalidate only the session used by this request. Never replay a tool
      // call automatically: the remote side effect may already have occurred.
      if (response.status === 404 && session && this.sessionId === session) {
        this.connected = false;
        this.sessionId = null;
      }
      const body = await response.text().catch(() => "");
      throw new Error(
        `MCP HTTP ${response.status} (${this.config.id}): ${body.slice(0, 200)}`,
      );
    }
    const sid = response.headers.get("mcp-session-id");
    if (sid && method === "initialize") this.sessionId = sid;

    const contentType = response.headers.get("content-type") ?? "";
    const data: JsonRpcResponse = contentType.includes("text/event-stream")
      ? await readSseReply(response, id)
      : await response.json() as JsonRpcResponse;
    if (data?.id !== id || (!("result" in data) && !data.error))
      throw new Error(`Invalid MCP response for id=${id}`);
    if (data.error) {
      throw new Error(`MCP error ${data.error.code}: ${data.error.message}`);
    }
    return data.result;
  }
}

async function readSseReply(response: Response, id: number): Promise<JsonRpcResponse> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing MCP response stream");
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const events = buffer.split(/\r?\n\r?\n/);
      if (!done) buffer = events.pop()!;
      for (const event of events) {
        const payload = event.split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart()).join("\n");
        if (!payload) continue;
        try {
          const reply = JSON.parse(payload) as JsonRpcResponse;
          if (reply?.id === id && ("result" in reply || reply.error)) return reply;
        } catch { /* Ignore non-JSON events and keep reading. */ }
      }
      if (done) throw new Error(`MCP stream ended without a reply for id=${id}`);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
