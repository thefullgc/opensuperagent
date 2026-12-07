/**
 * Phase 2 NDJSON JSON-RPC 2.0. Protocol version is 1.
 * A mismatch closes the socket. There is no downgrade.
 */

export const PROTOCOL_VERSION = 1;

/** Guest loopback port. The host proxy is reached through a unix-socket splice. */
export const GUEST_PROXY_PORT = 18443;

export const RpcCode = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  sandboxStart: 1001,
  protocolMismatch: 1002,
  cancelled: 1003,
  timeout: 1004,
  cgroupUnavailable: 1005,
} as const;

export type RpcId = string | number;

export interface RpcErrorBody {
  code: number;
  message: string;
}

export interface RpcRequest {
  jsonrpc: "2.0";
  id?: RpcId;
  method: string;
  params?: unknown;
}

export interface RpcSuccess {
  jsonrpc: "2.0";
  id: RpcId | null;
  result: unknown;
}

export interface RpcFailure {
  jsonrpc: "2.0";
  id: RpcId | null;
  error: RpcErrorBody;
}

export class ProtocolError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

const MODEL_FIELDS = ["provider", "protocol", "baseUrl", "model", "maxTokens"] as const;

export interface PromptModel {
  provider: string;
  protocol: "openai-compatible" | "anthropic";
  baseUrl: string;
  model: string;
  maxTokens?: number;
}

export interface HelloParams {
  protocol: number;
  backend: string;
  taskId: string;
}

export interface PromptParams {
  runId: string;
  text: string;
  model: PromptModel;
}

export interface AbortParams {
  runId: string;
  reason?: string;
}

export interface FinishedParams {
  runId: string;
  status: "completed" | "failed" | "aborted";
  error?: string;
}

export interface SubmitResultParams {
  runId: string;
  taskId: string;
  sessionId: string;
  toolCallId: string;
  outcome: "completed" | "failed" | "needs_input";
  notice: string;
  summary: string;
  artifacts?: string[];
}

export interface JournalParams {
  scope: string;
  kind: string;
  summary: string;
  payload?: unknown;
}

export function encodeMessage(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

export function errorResponse(id: RpcId | null, code: number, message: string): RpcFailure {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function successResponse(id: RpcId | null, result: unknown): RpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

export function helloRequest(taskId: string): RpcRequest {
  return {
    jsonrpc: "2.0",
    id: "hello-1",
    method: "hello",
    params: { protocol: PROTOCOL_VERSION, backend: "bwrap", taskId },
  };
}

export interface DecodedLine {
  ok: boolean;
  value?: unknown;
  code?: number;
  message?: string;
}

/** One NDJSON line. A bad line is a parse error, not an exception. */
export function decodeLine(line: string): DecodedLine {
  const trimmed = line.trim();
  if (!trimmed) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false, code: RpcCode.parseError, message: "invalid json" };
  }
}

export class NdjsonBuffer {
  private pending = "";

  push(chunk: Buffer | string): DecodedLine[] {
    this.pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const lines = this.pending.split("\n");
    this.pending = lines.pop() ?? "";
    const out: DecodedLine[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      out.push(decodeLine(line));
    }
    return out;
  }
}

export function isResponse(value: unknown): value is RpcSuccess | RpcFailure {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.jsonrpc === "2.0" && "id" in record && !("method" in record) &&
    ("result" in record || "error" in record);
}

export function asRequest(value: unknown): RpcRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProtocolError(RpcCode.invalidRequest, "request must be an object");
  }
  const record = value as Record<string, unknown>;
  if (record.jsonrpc !== "2.0" || typeof record.method !== "string" || !record.method) {
    throw new ProtocolError(RpcCode.invalidRequest, "invalid json-rpc request");
  }
  if (
    record.id !== undefined &&
    typeof record.id !== "string" &&
    typeof record.id !== "number"
  ) {
    throw new ProtocolError(RpcCode.invalidRequest, "invalid json-rpc id");
  }
  return {
    jsonrpc: "2.0",
    method: record.method,
    id: record.id as RpcId | undefined,
    params: record.params,
  };
}

/**
 * The only fields that may cross the socket. `apiKey` is rejected, not stripped
 * silently, so a caller that put a key on the object fails closed.
 */
export function parsePromptModel(value: unknown): PromptModel {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProtocolError(RpcCode.invalidParams, "model must be an object");
  }
  const record = value as Record<string, unknown>;
  if ("apiKey" in record) {
    throw new ProtocolError(RpcCode.invalidParams, "model must not contain apiKey");
  }
  for (const key of Object.keys(record)) {
    if (!MODEL_FIELDS.includes(key as (typeof MODEL_FIELDS)[number])) {
      throw new ProtocolError(RpcCode.invalidParams, `model field ${key} is not allowed`);
    }
  }
  const protocol = record.protocol ?? "openai-compatible";
  if (protocol !== "openai-compatible" && protocol !== "anthropic") {
    throw new ProtocolError(RpcCode.invalidParams, "model.protocol is invalid");
  }
  if (typeof record.provider !== "string" || !record.provider) {
    throw new ProtocolError(RpcCode.invalidParams, "model.provider is required");
  }
  if (typeof record.baseUrl !== "string" || !record.baseUrl) {
    throw new ProtocolError(RpcCode.invalidParams, "model.baseUrl is required");
  }
  if (typeof record.model !== "string" || !record.model) {
    throw new ProtocolError(RpcCode.invalidParams, "model.model is required");
  }
  if (record.maxTokens !== undefined && (typeof record.maxTokens !== "number" || record.maxTokens <= 0)) {
    throw new ProtocolError(RpcCode.invalidParams, "model.maxTokens must be a positive number");
  }
  const model: PromptModel = {
    provider: record.provider,
    protocol,
    baseUrl: record.baseUrl,
    model: record.model,
  };
  if (typeof record.maxTokens === "number") model.maxTokens = record.maxTokens;
  return model;
}

/** Copy the allowlist. An input `apiKey` is dropped and never serialized. */
export function buildPromptModel(input: {
  provider: string;
  protocol?: PromptModel["protocol"];
  baseUrl: string;
  model: string;
  maxTokens?: number;
  apiKey?: string;
}): PromptModel {
  const model: PromptModel = {
    provider: input.provider,
    protocol: input.protocol ?? "openai-compatible",
    baseUrl: input.baseUrl,
    model: input.model,
  };
  if (input.maxTokens !== undefined) model.maxTokens = input.maxTokens;
  return parsePromptModel(model);
}

export function parseHello(params: unknown): HelloParams {
  if (!params || typeof params !== "object") {
    throw new ProtocolError(RpcCode.invalidParams, "hello params are required");
  }
  const record = params as Record<string, unknown>;
  if (typeof record.protocol !== "number" || typeof record.taskId !== "string" || !record.taskId) {
    throw new ProtocolError(RpcCode.invalidParams, "hello params are invalid");
  }
  if (record.backend !== "bwrap") {
    throw new ProtocolError(RpcCode.invalidParams, "hello backend must be bwrap");
  }
  return { protocol: record.protocol, backend: "bwrap", taskId: record.taskId };
}

/** True when a secret value would be serialized onto the socket. */
export function payloadHasSecret(value: unknown, secret: string): boolean {
  if (!secret || secret.length < 8) return false;
  return JSON.stringify(value).includes(secret);
}

export function parseSubmitResult(value: unknown): SubmitResultParams {
  const record = objectParams(value);
  const outcome = record.outcome;
  if (outcome !== "completed" && outcome !== "failed" && outcome !== "needs_input") {
    throw new ProtocolError(RpcCode.invalidParams, "submit_result outcome is invalid");
  }
  for (const key of ["runId", "taskId", "sessionId", "toolCallId", "notice", "summary"] as const) {
    if (typeof record[key] !== "string") {
      throw new ProtocolError(RpcCode.invalidParams, `submit_result ${key} is invalid`);
    }
  }
  if (
    record.artifacts !== undefined &&
    (!Array.isArray(record.artifacts) || !record.artifacts.every((item) => typeof item === "string"))
  ) {
    throw new ProtocolError(RpcCode.invalidParams, "submit_result artifacts are invalid");
  }
  return {
    runId: record.runId as string,
    taskId: record.taskId as string,
    sessionId: record.sessionId as string,
    toolCallId: record.toolCallId as string,
    outcome,
    notice: record.notice as string,
    summary: record.summary as string,
    artifacts: record.artifacts as string[] | undefined,
  };
}

export function parseJournal(value: unknown): JournalParams {
  const record = objectParams(value);
  for (const key of ["scope", "kind", "summary"] as const) {
    if (typeof record[key] !== "string") {
      throw new ProtocolError(RpcCode.invalidParams, `journal ${key} is invalid`);
    }
  }
  return {
    scope: record.scope as string,
    kind: record.kind as string,
    summary: record.summary as string,
    payload: record.payload,
  };
}

export function parseFinished(value: unknown): FinishedParams {
  const record = objectParams(value);
  if (typeof record.runId !== "string" || !record.runId) {
    throw new ProtocolError(RpcCode.invalidParams, "session.finished runId is invalid");
  }
  if (record.status !== "completed" && record.status !== "failed" && record.status !== "aborted") {
    throw new ProtocolError(RpcCode.invalidParams, "session.finished status is invalid");
  }
  if (record.error !== undefined && typeof record.error !== "string") {
    throw new ProtocolError(RpcCode.invalidParams, "session.finished error is invalid");
  }
  return {
    runId: record.runId,
    status: record.status,
    error: record.error as string | undefined,
  };
}

function objectParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProtocolError(RpcCode.invalidParams, "params must be an object");
  }
  return value as Record<string, unknown>;
}
