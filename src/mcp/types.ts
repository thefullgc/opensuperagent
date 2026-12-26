export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpCallResult {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpServerStatus {
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  state: "disabled" | "idle" | "connected" | "failed";
  tools: McpToolInfo[];
  lastError: string | null;
  lastConnectedAt: string | null;
}

export interface McpTransport {
  isConnected(): boolean;
  connect(signal?: AbortSignal): Promise<void>;
  listTools(signal?: AbortSignal): Promise<McpToolInfo[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult>;
  close(): Promise<void>;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc?: "2.0";
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_CLIENT_INFO = {
  name: "opensuperagent",
  version: "0.2.0",
} as const;
