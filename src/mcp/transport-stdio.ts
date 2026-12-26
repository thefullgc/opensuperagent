import { spawn, type ChildProcess } from "node:child_process";
import { scrubEnv } from "../execution/runner.js";
import type { McpServerConfig } from "../settings/store.js";
import {
  MCP_CLIENT_INFO,
  MCP_PROTOCOL_VERSION,
  type JsonRpcResponse,
  type McpCallResult,
  type McpToolInfo,
  type McpTransport,
} from "./types.js";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Zero-dependency MCP JSON-RPC 2.0 client over stdio (newline-delimited JSON).
 * Spawns the MCP server with a scrubbed environment plus only the explicitly
 * configured server env variables.
 */
export class StdioMcpTransport implements McpTransport {
  private child: ChildProcess | null = null;
  private connected = false;
  private nextId = 1;
  private buffer = "";
  private stderrTail = "";
  private readonly pending = new Map<number, PendingCall>();

  constructor(private readonly config: McpServerConfig) {}

  isConnected(): boolean {
    return this.connected && this.child !== null && !this.child.killed;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.isConnected()) return;
    if (!this.config.command) {
      throw new Error(`MCP server ${this.config.id} has no command configured`);
    }
    await this.close();

    const env: NodeJS.ProcessEnv = {
      ...scrubEnv(),
      ...this.config.env,
    };
    const child = spawn(this.config.command, this.config.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    this.child = child;
    this.buffer = "";
    this.stderrTail = "";

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    child.on("error", (err) => {
      this.failAll(
        new Error(
          `MCP stdio process error (${this.config.id}): ${err.message}`,
        ),
      );
      this.connected = false;
      this.child = null;
    });
    child.on("exit", (code, sig) => {
      const detail = this.stderrTail.trim()
        ? ` (${this.stderrTail.trim().slice(-240)})`
        : "";
      this.failAll(
        new Error(
          `MCP stdio server ${this.config.id} exited (code=${code ?? "null"}, signal=${sig ?? "none"})${detail}`,
        ),
      );
      this.connected = false;
      this.child = null;
    });

    await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
      signal,
    );
    this.notify("notifications/initialized", {});
    this.connected = true;
  }

  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    if (!this.isConnected()) await this.connect(signal);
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
    if (!this.isConnected()) await this.connect(signal);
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
    this.connected = false;
    this.failAll(new Error(`MCP stdio server ${this.config.id} closed`));
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.stdin?.end();
      child.kill("SIGTERM");
    } catch {
      /* already exited */
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve();
      }, 1500);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) {
      return Promise.reject(
        new Error(`MCP stdio server ${this.config.id} is not running`),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("MCP call aborted"));
    }

    const id = this.nextId++;
    const timeoutMs = this.config.timeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error("MCP call aborted"));
      };
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(
          new Error(
            `MCP request ${method} timed out after ${timeoutMs}ms (${this.config.id})`,
          ),
        );
      }, timeoutMs);
      timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer,
      });

      try {
        stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
        }
        signal?.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (typeof msg.id !== "number") continue;
      const entry = this.pending.get(msg.id);
      if (!entry) continue;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new Error(
            `MCP error ${msg.error.code}: ${msg.error.message}`,
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}
