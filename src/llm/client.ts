import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { providerRoot } from "./endpoint.js";
import type { LlmConfig } from "./types.js";

export function loadLlmConfig(
  cwd = process.cwd(),
  dataRoot?: string,
): LlmConfig | null {
  const fromEnvKey =
    process.env.DEEPSEEK_API_KEY ?? process.env.OPENSUPERAGENT_LLM_API_KEY;
  const baseUrl =
    process.env.OPENSUPERAGENT_LLM_BASE_URL ?? "https://api.deepseek.com";
  const routerModel =
    process.env.OPENSUPERAGENT_LLM_ROUTER_MODEL ?? "deepseek-flash";
  const agentModel =
    process.env.OPENSUPERAGENT_LLM_AGENT_MODEL ??
    process.env.OPENSUPERAGENT_LLM_WORKER_MODEL ??
    "deepseek-flash";

  const secretPaths = [
    resolve(cwd, "secrets/llm.json"),
    resolve(cwd, "data/secrets/llm.json"),
    ...(dataRoot ? [resolve(dataRoot, "secrets/llm.json")] : []),
  ];
  for (const p of secretPaths) {
    if (!existsSync(p)) continue;
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<LlmConfig> & {
      api_key?: string;
      workerModel?: string;
    };
    const apiKey = raw.apiKey ?? raw.api_key ?? fromEnvKey;
    if (!apiKey) continue;
    return {
      provider: raw.provider ?? "deepseek",
      protocol: raw.protocol ?? "openai-compatible",
      baseUrl: raw.baseUrl ?? baseUrl,
      apiKey,
      routerModel: raw.routerModel ?? routerModel,
      agentModel: raw.agentModel ?? raw.workerModel ?? agentModel,
      maxTokens: raw.maxTokens ?? 8192,
    };
  }

  if (!fromEnvKey) return null;
  return {
    provider: "deepseek",
    baseUrl,
    apiKey: fromEnvKey,
    routerModel,
    agentModel,
    maxTokens: 8192,
  };
}

/** Model discovery and connectivity probes only; Pizza owns agent execution. */
export class LlmClient {
  constructor(
    private readonly config: Pick<
      LlmConfig,
      "provider" | "protocol" | "baseUrl" | "apiKey"
    >,
  ) {}

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    const headers: Record<string, string> =
      this.config.protocol === "anthropic"
        ? {
            "x-api-key": this.config.apiKey,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
          }
        : {
            ...(this.config.apiKey
              ? { Authorization: `Bearer ${this.config.apiKey}` }
              : {}),
            "Content-Type": "application/json",
          };
    const root = providerRoot(this.config.baseUrl, this.config.protocol);
    const version = this.config.protocol === "anthropic" ? "/v1" : "";
    const response = await fetch(`${root}${version}${path}`, {
      ...init,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok)
      throw new Error(
        `LLM provider ${this.config.provider} returned HTTP ${response.status}`,
      );
    try {
      return (await response.json()) as T;
    } catch {
      // A parser error can contain raw gateway output.
      throw new Error("Invalid JSON response from model provider");
    }
  }

  async models(): Promise<string[]> {
    const result = await this.request<{ data?: unknown[] }>("/models", {
      method: "GET",
    });
    if (!Array.isArray(result?.data))
      throw new Error("Invalid model list response");
    const models = result.data.flatMap((entry) => {
      if (
        !entry ||
        typeof entry !== "object" ||
        !("id" in entry) ||
        typeof entry.id !== "string"
      )
        return [];
      const id = entry.id.trim();
      return id && id.length <= 200 ? [id] : [];
    });
    return [...new Set(models)];
  }

  async test(model: string): Promise<void> {
    const anthropic = this.config.protocol === "anthropic";
    const tokenParameter =
      !anthropic && new URL(this.config.baseUrl).hostname === "api.openai.com"
        ? "max_completion_tokens"
        : "max_tokens";
    const data = await this.request<{
      content?: unknown[];
      choices?: { message?: unknown }[];
    }>(anthropic ? "/messages" : "/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with OK only." }],
        [tokenParameter]: 32,
      }),
    });
    if (
      anthropic
        ? !Array.isArray(data.content) || !data.content.length
        : !data.choices?.[0]?.message
    )
      throw new Error("LLM returned an empty probe response");
  }

  /** Single-turn text completion (used by control-plane utilities like AI Agent Architect). */
  async completeText(input: {
    model: string;
    system: string;
    user: string;
    maxTokens?: number;
    timeoutMs?: number;
  }): Promise<string> {
    const anthropic = this.config.protocol === "anthropic";
    const maxTokens = input.maxTokens ?? 2400;
    const headers: Record<string, string> = anthropic
      ? {
          "x-api-key": this.config.apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        }
      : {
          ...(this.config.apiKey
            ? { Authorization: `Bearer ${this.config.apiKey}` }
            : {}),
          "Content-Type": "application/json",
        };
    const root = providerRoot(this.config.baseUrl, this.config.protocol);
    const version = anthropic ? "/v1" : "";
    const tokenParameter =
      !anthropic && new URL(this.config.baseUrl).hostname === "api.openai.com"
        ? "max_completion_tokens"
        : "max_tokens";
    const payload = anthropic
      ? {
          model: input.model,
          system: input.system,
          messages: [{ role: "user", content: input.user }],
          max_tokens: maxTokens,
        }
      : {
          model: input.model,
          messages: [
            { role: "system", content: input.system },
            { role: "user", content: input.user },
          ],
          [tokenParameter]: maxTokens,
        };
    const response = await fetch(
      `${root}${version}${anthropic ? "/messages" : "/chat/completions"}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(input.timeoutMs ?? 45_000),
      },
    );
    if (!response.ok) {
      throw new Error(
        `LLM provider ${this.config.provider} returned HTTP ${response.status}`,
      );
    }
    const data = (await response.json()) as {
      content?: { type?: string; text?: string }[];
      choices?: { message?: { content?: string | null } }[];
    };
    const text = anthropic
      ? (data.content ?? [])
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("\n")
      : String(data.choices?.[0]?.message?.content ?? "");
    if (!text.trim()) {
      throw new Error("LLM returned an empty completion");
    }
    return text.trim();
  }
}
