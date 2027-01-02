import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { LlmConfig } from "../llm/types.js";
import { providerRoot } from "../llm/endpoint.js";
import { agentProfile } from "../agent/definition.js";

const httpUrl = z
  .string()
  .trim()
  .url()
  .refine((s) => {
    try {
      const u = new URL(s);
      return (
        ["https:", "http:"].includes(u.protocol) &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash
      );
    } catch {
      return false;
    }
  }, "Use an HTTP(S) URL without credentials, query or fragment")
  .transform((s) => s.replace(/\/+$/, ""));
const modelName = z.string().trim().min(1).max(200);
const names = z.array(z.string().trim().min(1).max(200)).max(200);
export const providerEndpoint = httpUrl.refine(
  (url) => !/\/(chat\/completions|messages|models)$/i.test(url),
  "Use a base URL without the model or completion endpoint",
);
export const ModelMetaSchema = z.object({
  contextWindow: z.number().int().min(1024).max(10_000_000).optional(),
  maxTokens: z.number().int().min(64).max(262_144).optional(),
  reasoning: z.boolean().optional(),
  thinkingLevel: z.enum(["off", "low", "medium", "high"]).optional(),
  inputCostPer1M: z.number().min(0).optional(),
  outputCostPer1M: z.number().min(0).optional(),
});
export type ModelMeta = z.infer<typeof ModelMetaSchema>;
export const ProviderSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/),
  name: z.string().trim().min(1).max(100),
  protocol: z
    .enum(["openai-compatible", "anthropic"])
    .default("openai-compatible"),
  baseUrl: httpUrl,
  apiKey: z.string().max(4096).default(""),
  models: z.array(modelName).max(200).transform((items) => [...new Set(items)]).default([]),
  maxTokens: z.number().int().min(64).max(262144).default(8192),
  modelConfigs: z.record(z.string(), ModelMetaSchema).default({}),
});
export type Provider = z.infer<typeof ProviderSchema>;
const ProviderWrite = ProviderSchema.extend({
  baseUrl: providerEndpoint,
  modelConfigs: ProviderSchema.shape.modelConfigs.unwrap().optional(),
  clearApiKey: z.boolean().optional(),
  createOnly: z.boolean().optional(),
  initialModels: z.object({ router: modelName, agent: modelName }).optional(),
});

export const McpServerSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/),
  name: z.string().trim().min(1).max(100),
  transport: z.enum(["stdio", "http"]),
  enabled: z.boolean().default(true),
  command: z.string().trim().max(500).optional(),
  args: z.array(z.string().max(1000)).max(64).default([]),
  env: z.record(z.string(), z.string()).default({}),
  url: z.union([httpUrl, z.literal("")]).optional(),
  headers: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
  allowedTools: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
  createdAt: z.string().default(""),
});
export type McpServerConfig = z.infer<typeof McpServerSchema>;
const FORBIDDEN_VAULT_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "proxy-authorization",
  "proxy-connection",
  "upgrade",
]);

export const VaultCredentialSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/),
  name: z.string().trim().min(1).max(100),
  /**
   * - env_proxy: injects opaque placeholder env var; Egress Proxy substitutes real value ONLY on allowDomains.
   * - env_direct: injects secret directly as env var inside isolated sandbox.
   * - secret_file: mounts secret read-only at /run/secrets/<fileName> (0400).
   */
  kind: z.enum(["env_proxy", "env_direct", "secret_file"]).default("env_proxy"),
  envVar: z
    .string()
    .trim()
    .regex(/^[A-Z_][A-Z0-9_]{0,127}$/, "Use UPPER_SNAKE_CASE for environment variables")
    .optional(),
  fileName: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]{1,120}$/, "Use a safe filename without path separators")
    .refine(
      (v) => v !== "." && v !== ".." && !v.includes(".."),
      "Filename must not be '.' or '..'",
    )
    .optional(),
  allowDomains: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(255)
        .refine(
          (v) =>
            v !== "*" &&
            !/[:/@\s]/.test(v) &&
            /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
              v,
            ),
          "Allowed domain must be a valid hostname or *.domain pattern (wildcard '*' is forbidden)",
        ),
    )
    .max(100)
    .default([]),
  /** Optional header name for reverse-proxy substitution (defaults to Authorization: Bearer). */
  headerName: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,100}$/, "Invalid HTTP header name")
    .refine(
      (v) => !FORBIDDEN_VAULT_HEADERS.has(v.toLowerCase()),
      "Header name is reserved and cannot be used for vault injection",
    )
    .optional(),
  value: z.string().max(65_536).default(""),
});
export type VaultCredential = z.infer<typeof VaultCredentialSchema>;

export const VaultSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(""),
  scope: z.enum(["global", "project", "agent", "channel"]).default("project"),
  credentials: z.array(VaultCredentialSchema).max(100).default([]),
  createdAt: z.string().default(""),
  updatedAt: z.string().default(""),
});
export type VaultConfig = z.infer<typeof VaultSchema>;

export const WorkerTokenSchema = z.object({
  id: z.string().min(1).max(60),
  name: z.string().trim().min(1).max(100),
  tokenHash: z.string().min(1),
  tokenPrefix: z.string().min(1),
  labels: z.record(z.string(), z.string()).default({}),
  createdAt: z.string(),
});
export type WorkerTokenRecord = z.infer<typeof WorkerTokenSchema>;

const selection = z.object({
  providerId: z.string(),
  model: z.string().trim().min(1).max(200),
});
export const RoutingSchema = z.preprocess((input) => {
  if (input && typeof input === "object" && "worker" in input && !("agent" in input))
    return { ...input, agent: input.worker };
  return input;
}, z.object({
  router: selection.nullable(),
  agent: selection.nullable(),
  fallback: z.array(selection).max(5).default([]),
  profiles: z.record(z.string(), selection).default({}).transform((profiles) => {
    for (const name of Object.keys(profiles)) {
      const key = agentProfile(name);
      if (key === name) continue;
      profiles[key] ??= profiles[name]!;
      delete profiles[name];
    }
    return profiles;
  }),
}));
export type ModelRouting = z.infer<typeof RoutingSchema>;
const GithubSchema = z.object({
  receiveMode: z.enum(["webhook", "polling"]).default("webhook"),
  enabled: z.boolean().default(false),
  apiBaseUrl: httpUrl.default("https://api.github.com"),
  token: z.string().max(4096).default(""),
  webhookSecret: z.string().max(4096).default(""),
  repos: names.default([]),
  actors: names.default([]),
  autoReviewRepos: names.default([]),
  botLogin: z.string().max(200).default(""),
  mention: z.string().min(1).max(100).default("@opensuperagent"),
});
const FeishuSchema = z.object({
  enabled: z.boolean().default(false),
  receiveMode: z.enum(["websocket", "webhook"]).default("websocket"),
  apiBaseUrl: httpUrl.default("https://open.feishu.cn/open-apis"),
  appId: z.string().max(200).default(""),
  appSecret: z.string().max(4096).default(""),
  verificationToken: z.string().max(4096).default(""),
  encryptKey: z.string().max(4096).default(""),
  chats: names.default([]),
  actors: names.default([]),
  acknowledgeTasks: z.boolean().default(false),
  botOpenId: z.string().max(200).default(""),
});
const WebhookSchema = z.object({
  enabled: z.boolean().default(false),
  secret: z.string().max(4096).default(""),
  callbackUrl: z.union([httpUrl, z.literal("")]).default(""),
  outboundSecret: z.string().max(4096).default(""),
  actors: names.default([]),
});
const DiscordSchema = z.object({
  enabled: z.boolean().default(false),
  token: z.string().max(4096).default(""),
  /** Empty = answer in any guild channel the bot can see; restrict when set. */
  channels: names.default([]),
  /** Empty = accept everyone. */
  actors: names.default([]),
  /** When true the bot answers every message in allowed channels; otherwise
   *  only @mentions and DMs. */
  answerAll: z.boolean().default(false),
});
const TelegramSchema = z.object({
  enabled: z.boolean().default(false),
  token: z.string().max(4096).default(""),
  /** Chat id allowlist; empty = accept every chat. */
  chats: names.default([]),
  actors: names.default([]),
});
export const AdaptersSchema = z.object({
  github: GithubSchema.prefault({}),
  feishu: FeishuSchema.prefault({}),
  webhook: WebhookSchema.prefault({}),
  discord: DiscordSchema.prefault({}),
  telegram: TelegramSchema.prefault({}),
});

/**
 * One channel instance — multi-instance bots (discord/telegram today).
 * `config` mirrors the per-type singleton shape (token + allowlists) so the
 * adapters stay type-driven.
 */
export const ChannelInstanceSchema = z.object({
  id: z.string().min(1).max(80),
  type: z.enum(["discord", "telegram"]),
  name: z.string().trim().min(1).max(60),
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().default(""),
});
export type ChannelInstance = z.infer<typeof ChannelInstanceSchema>;
export type AdaptersConfig = z.infer<typeof AdaptersSchema>;
const OwnerSchema = z.object({
  username: z.string().trim().min(1).max(60),
  /** scrypt hash as N:r:salt:hash hex; never leaves the server. */
  passwordHash: z.string(),
  createdAt: z.string(),
});
const SessionSchema = z.object({
  token: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
});
const setupStep = (step: string) => step === "workers" ? "agents" : step;
const SetupSchema = z.object({
  completed: z.boolean().default(false),
  skipped: z.array(z.string().transform(setupStep)).default([]),
});
const Schema = z.object({
  version: z.literal(1).default(1),
  revision: z.number().int().default(0),
  providers: z.array(ProviderSchema).default([]),
  routing: RoutingSchema.default({ router: null, agent: null, fallback: [], profiles: {} }),
  adapters: AdaptersSchema.prefault({}),
  channels: z.array(ChannelInstanceSchema).default([]),
  mcpServers: z.array(McpServerSchema).default([]),
  vaults: z.array(VaultSchema).default([]),
  workerTokens: z.array(WorkerTokenSchema).default([]),
  repoSecrets: z.record(z.string(), z.string()).default({}),
  owner: OwnerSchema.nullable().default(null),
  sessions: z.array(SessionSchema).default([]),
  setup: SetupSchema.prefault({}),
});
type Settings = z.infer<typeof Schema>;
const secretFields = {
  github: ["token", "webhookSecret"],
  feishu: ["appSecret", "verificationToken", "encryptKey"],
  webhook: ["secret", "outboundSecret"],
  discord: ["token"],
  telegram: ["token"],
} as const;
export class SettingsError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** Secrets are never returned to the browser. Writes are synchronous, atomic and 0600. */
export class SettingsStore {
  private state: Settings;
  readonly file: string;
  constructor(dataRoot: string, legacy: LlmConfig | null = null) {
    this.file = join(dataRoot, "secrets", "runtime.json");
    const existed = existsSync(this.file);
    this.state = existed
      ? Schema.parse(JSON.parse(readFileSync(this.file, "utf8")))
      : Schema.parse({});
    // One-time import. After runtime.json exists, a later llm.json edit is ignored.
    if (!existed && legacy) {
      const provider = ProviderSchema.parse({
        id: legacy.provider.replace(/[^a-zA-Z0-9_-]/g, "-") || "legacy",
        name: legacy.provider,
        protocol: legacy.protocol ?? "openai-compatible",
        baseUrl: legacy.baseUrl,
        apiKey: legacy.apiKey,
        models: [...new Set([legacy.routerModel, legacy.agentModel])],
        maxTokens: legacy.maxTokens,
      });
      const next = structuredClone(this.state);
      next.providers = [provider];
      next.routing = {
        router: { providerId: provider.id, model: legacy.routerModel },
        agent: { providerId: provider.id, model: legacy.agentModel },
        fallback: [],
        profiles: {},
      };
      this.commit(next);
    } else if (existed) chmodSync(this.file, 0o600);
    this.migrateSingletonChannels();
  }

  /**
   * One-time migration: a configured discord/telegram singleton becomes a
   * channel instance of the same id so existing installs keep working.
   */
  private migrateSingletonChannels() {
    const next = structuredClone(this.state);
    let changed = false;
    for (const type of ["discord", "telegram"] as const) {
      const singleton = next.adapters[type];
      const already = next.channels.some((c) => c.type === type);
      if ((singleton.enabled || singleton.token) && !already) {
        next.channels.push({
          id: type,
          type,
          name: type === "discord" ? "Discord Bot" : "Telegram Bot",
          enabled: singleton.enabled,
          config: { ...singleton },
          createdAt: new Date().toISOString(),
        });
        changed = true;
      }
    }
    if (changed) this.commit(next);
  }

  get channels(): ChannelInstance[] {
    return structuredClone(this.state.channels);
  }

  channel(id: string): ChannelInstance | null {
    return structuredClone(this.state.channels.find((c) => c.id === id) ?? null);
  }

  saveChannel(input: {
    id?: string;
    type: "discord" | "telegram";
    name: string;
    enabled: boolean;
    config: Record<string, unknown>;
  }): ChannelInstance {
    if (!input.name.trim()) throw new SettingsError("Channel name is required");
    const next = structuredClone(this.state);
    const id = input.id ?? `ch_${randomBytes(6).toString("hex")}`;
    const index = next.channels.findIndex((c) => c.id === id);
    const existing = index >= 0 ? next.channels[index]! : null;
    if (existing && existing.type !== input.type)
      throw new SettingsError("Channel type cannot change");
    // Keep a stored token when the form submits an empty secret field.
    const config = { ...input.config };
    if (existing && (config.token === "" || config.token == null))
      config.token = (existing.config as { token?: string }).token;
    const instance: ChannelInstance = {
      id,
      type: input.type,
      name: input.name.trim(),
      enabled: input.enabled,
      config,
      createdAt: existing?.createdAt || new Date().toISOString(),
    };
    if (index >= 0) next.channels[index] = instance;
    else next.channels.push(instance);
    this.commit(next);
    return structuredClone(instance);
  }

  deleteChannel(id: string): void {
    const next = structuredClone(this.state);
    const before = next.channels.length;
    next.channels = next.channels.filter((c) => c.id !== id);
    if (next.channels.length === before) throw new SettingsError("Channel not found", 404);
    this.commit(next);
  }

  get mcpServers(): McpServerConfig[] {
    return structuredClone(this.state.mcpServers);
  }

  mcpServer(id: string): McpServerConfig | null {
    return structuredClone(
      this.state.mcpServers.find((server) => server.id === id) ?? null,
    );
  }

  saveMcpServer(input: unknown): McpServerConfig {
    const parsed = McpServerSchema.parse(input);
    if (parsed.transport === "stdio" && !parsed.command)
      throw new SettingsError("stdio MCP server requires a command");
    if (parsed.transport === "http" && !parsed.url)
      throw new SettingsError("http MCP server requires a URL");
    const next = structuredClone(this.state);
    const index = next.mcpServers.findIndex((s) => s.id === parsed.id);
    const existing = index >= 0 ? next.mcpServers[index]! : null;
    // Only carry credentials forward to the same destination.
    const destinationChanged = existing && (
      existing.transport !== parsed.transport ||
      (parsed.transport === "http"
        ? existing.url !== parsed.url
        : existing.command !== parsed.command ||
          JSON.stringify(existing.args) !== JSON.stringify(parsed.args))
    );
    const mergeSecretMap = (
      incoming: Record<string, string>,
      prior: Record<string, string> | undefined,
    ) => {
      const merged: Record<string, string> = Object.create(null);
      for (const [k, v] of Object.entries(incoming)) {
        if (destinationChanged && v === "" && prior?.[k])
          throw new SettingsError("Re-enter credentials for the new MCP destination");
        merged[k] = v === "" && prior?.[k] ? prior[k]! : v;
      }
      return merged;
    };
    const record: McpServerConfig = {
      ...parsed,
      env: mergeSecretMap(parsed.env, existing?.env),
      headers: mergeSecretMap(parsed.headers, existing?.headers),
      createdAt: existing?.createdAt || new Date().toISOString(),
    };
    if (index >= 0) next.mcpServers[index] = record;
    else next.mcpServers.push(record);
    this.commit(next);
    return structuredClone(record);
  }

  deleteMcpServer(id: string): void {
    const next = structuredClone(this.state);
    const before = next.mcpServers.length;
    next.mcpServers = next.mcpServers.filter((s) => s.id !== id);
    if (next.mcpServers.length === before)
      throw new SettingsError("MCP server not found", 404);
    this.commit(next);
  }

  // --- Vaults (decoupled credential containers) ---

  get vaults(): VaultConfig[] {
    return structuredClone(this.state.vaults);
  }

  vault(id: string): VaultConfig | null {
    return structuredClone(
      this.state.vaults.find((v) => v.id === id) ?? null,
    );
  }

  saveVault(input: unknown): VaultConfig {
    const parsed = VaultSchema.parse(input);
    const next = structuredClone(this.state);
    const index = next.vaults.findIndex((v) => v.id === parsed.id);
    const existing = index >= 0 ? next.vaults[index]! : null;
    const now = new Date().toISOString();
    const seenCredIds = new Set<string>();
    const credentials: VaultCredential[] = parsed.credentials.map((cred) => {
      if (seenCredIds.has(cred.id)) {
        throw new SettingsError(`Duplicate credential id: ${cred.id}`);
      }
      seenCredIds.add(cred.id);
      if (cred.kind === "secret_file" && !cred.fileName) {
        throw new SettingsError(`Credential ${cred.id}: secret_file requires fileName`);
      }
      if ((cred.kind === "env_proxy" || cred.kind === "env_direct") && !cred.envVar) {
        throw new SettingsError(`Credential ${cred.id}: ${cred.kind} requires envVar`);
      }
      if (cred.kind === "env_proxy" && cred.allowDomains.length === 0) {
        throw new SettingsError(
          `Credential ${cred.id}: env_proxy requires at least one allowed domain`,
        );
      }
      const prev = existing?.credentials.find((c) => c.id === cred.id);
      // Do not carry a secret across credential kind changes (e.g., env_proxy -> env_direct/secret_file downgrade)
      // or across expanded/altered domain allowlists.
      const kindChanged = Boolean(prev && prev.kind !== cred.kind);
      const domainsChanged =
        prev &&
        cred.kind === "env_proxy" &&
        JSON.stringify([...prev.allowDomains].sort()) !==
          JSON.stringify([...cred.allowDomains].sort());
      if ((kindChanged || domainsChanged) && !cred.value && prev?.value) {
        throw new SettingsError(
          `Credential ${cred.id}: re-enter secret value after changing ${kindChanged ? "injection mode" : "allowed domains"}`,
        );
      }
      const value = cred.value === "" && prev?.value ? prev.value : cred.value;
      if (!value) {
        throw new SettingsError(`Credential ${cred.id}: secret value is required`);
      }
      return {
        ...cred,
        allowDomains: [...new Set(cred.allowDomains.map((d) => d.toLowerCase()))],
        value,
      };
    });
    const record: VaultConfig = {
      ...parsed,
      credentials,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    if (index >= 0) next.vaults[index] = record;
    else next.vaults.push(record);
    this.commit(next);
    return structuredClone(record);
  }

  deleteVault(id: string): void {
    const next = structuredClone(this.state);
    const before = next.vaults.length;
    next.vaults = next.vaults.filter((v) => v.id !== id);
    if (next.vaults.length === before)
      throw new SettingsError("Vault not found", 404);
    this.commit(next);
  }

  resolveVaultCredentials(vaultIds: readonly string[]): (VaultCredential & { vaultId: string })[] {
    const out: (VaultCredential & { vaultId: string })[] = [];
    for (const id of vaultIds) {
      const v = this.state.vaults.find((item) => item.id === id);
      if (!v) continue;
      for (const cred of v.credentials) {
        if (!cred.value) continue;
        out.push({ ...structuredClone(cred), vaultId: v.id });
      }
    }
    return out;
  }

  // --- Remote Runtime Worker Join Tokens ---

  createWorkerToken(name: string, labels: Record<string, string> = {}): {
    record: Omit<WorkerTokenRecord, "tokenHash">;
    token: string;
  } {
    const trimmed = name.trim();
    if (!trimmed) throw new SettingsError("Worker token name is required");
    const raw = `osaw_${randomBytes(24).toString("hex")}`;
    const tokenHash = createHash("sha256").update(raw).digest("hex");
    const record: WorkerTokenRecord = {
      id: `wtk_${randomBytes(6).toString("hex")}`,
      name: trimmed,
      tokenHash,
      tokenPrefix: raw.slice(0, 12),
      labels,
      createdAt: new Date().toISOString(),
    };
    const next = structuredClone(this.state);
    next.workerTokens.push(record);
    this.commit(next);
    const { tokenHash: _omit, ...pub } = record;
    void _omit;
    return { record: pub, token: raw };
  }

  listWorkerTokens(): Omit<WorkerTokenRecord, "tokenHash">[] {
    return this.state.workerTokens.map(({ tokenHash: _omit, ...pub }) => {
      void _omit;
      return structuredClone(pub);
    });
  }

  verifyWorkerToken(rawToken: string): Omit<WorkerTokenRecord, "tokenHash"> | null {
    if (!rawToken) return null;
    const candidate = createHash("sha256").update(rawToken).digest();
    for (const entry of this.state.workerTokens) {
      const expected = Buffer.from(entry.tokenHash, "hex");
      if (
        candidate.length === expected.length &&
        timingSafeEqual(candidate, expected)
      ) {
        const { tokenHash: _omit, ...pub } = entry;
        void _omit;
        return structuredClone(pub);
      }
    }
    return null;
  }

  revokeWorkerToken(id: string): void {
    const next = structuredClone(this.state);
    const before = next.workerTokens.length;
    next.workerTokens = next.workerTokens.filter((t) => t.id !== id);
    if (next.workerTokens.length === before)
      throw new SettingsError("Worker token not found", 404);
    this.commit(next);
  }

  setRepoSecret(repoId: string, secret: string): void {
    const next = structuredClone(this.state);
    if (secret) next.repoSecrets[repoId] = secret;
    else delete next.repoSecrets[repoId];
    this.commit(next);
  }

  getRepoSecret(repoId: string): string | undefined {
    return this.state.repoSecrets[repoId];
  }

  hasRepoSecret(repoId: string): boolean {
    return Boolean(this.state.repoSecrets[repoId]);
  }

  deleteRepoSecret(repoId: string): void {
    if (!(repoId in this.state.repoSecrets)) return;
    const next = structuredClone(this.state);
    delete next.repoSecrets[repoId];
    this.commit(next);
  }

  get adapters(): AdaptersConfig {
    return structuredClone(this.state.adapters);
  }
  get routing(): ModelRouting {
    return structuredClone(this.state.routing);
  }
  get ready(): boolean {
    return !!this.state.routing.router && !!this.state.routing.agent;
  }
  snapshot() {
    const adapters = structuredClone(this.state.adapters) as unknown as Record<
      string,
      Record<string, unknown>
    >;
    for (const [name, fields] of Object.entries(secretFields))
      for (const key of fields) {
        adapters[name]![`${key}Configured`] = !!adapters[name]![key];
        delete adapters[name]![key];
      }
    return {
      revision: this.state.revision,
      providers: this.state.providers.map(({ apiKey, ...provider }) => ({
        ...provider,
        apiKeyConfigured: !!apiKey,
      })),
      routing: this.routing,
      adapters,
      channels: this.state.channels.map((c) => ({
        ...structuredClone(c),
        config: Object.fromEntries(
          Object.entries(c.config as Record<string, unknown>)
            .filter(([key]) => key !== "token")
            .map(([key, value]) => [key, value]),
        ),
        tokenConfigured: !!(c.config as { token?: string }).token,
      })),
      mcpServers: this.state.mcpServers.map((s) => ({
        id: s.id,
        name: s.name,
        transport: s.transport,
        enabled: s.enabled,
        command: s.command,
        args: [...s.args],
        envKeys: Object.keys(s.env),
        url: s.url,
        headerKeys: Object.keys(s.headers),
        timeoutMs: s.timeoutMs,
        allowedTools: [...s.allowedTools],
        createdAt: s.createdAt,
      })),
      vaults: this.state.vaults.map((v) => ({
        id: v.id,
        name: v.name,
        description: v.description,
        scope: v.scope,
        credentials: v.credentials.map((c) => ({
          id: c.id,
          name: c.name,
          kind: c.kind,
          envVar: c.envVar,
          fileName: c.fileName,
          allowDomains: [...c.allowDomains],
          headerName: c.headerName,
          configured: Boolean(c.value),
        })),
        createdAt: v.createdAt,
        updatedAt: v.updatedAt,
      })),
      workerTokens: this.listWorkerTokens(),
      owner: this.owner,
      setup: {
        completed: this.setupCompleted,
        skipped: this.setupSkipped,
      },
    };
  }
  provider(id: string): Provider {
    const p = this.state.providers.find((p) => p.id === id);
    if (!p) throw new SettingsError("Provider not found", 404);
    return structuredClone(p);
  }
  // A saved credential is only reusable at the original origin.
  providerKey(id: string, endpoint: string): string {
    const saved = this.provider(id);
    if (saved.apiKey && new URL(saved.baseUrl).origin !== new URL(endpoint).origin)
      throw new SettingsError("Re-enter the API key for the new provider address", 400);
    return saved.apiKey;
  }
  saveProvider(input: unknown, pins: { providerId: string; model: string }[] = []) {
    const { initialModels, createOnly, clearApiKey, ...incoming } = ProviderWrite.parse(input);
    const existing = this.state.providers.find((p) => p.id === incoming.id);
    if (existing && createOnly) throw new SettingsError("Provider ID already exists", 409);
    const provider: Provider = {
      ...incoming,
      modelConfigs: incoming.modelConfigs ?? existing?.modelConfigs ?? {},
      apiKey: clearApiKey ? "" : incoming.apiKey ||
        (existing ? this.providerKey(existing.id, incoming.baseUrl) : ""),
    };
    const next = structuredClone(this.state);
    const { router, agent, profiles } = next.routing;
    for (const ref of [router, agent, ...Object.values(profiles), ...pins]) {
      if (ref?.providerId === provider.id && !provider.models.includes(ref.model))
        throw new SettingsError(`Model ${ref.model} is still in use`, 409);
    }
    if (initialModels && !router && !agent) {
      for (const owner of ["router", "agent"] as const) {
        const model = initialModels[owner];
        if (!provider.models.includes(model))
          throw new SettingsError("Select an attached model", 400);
        next.routing[owner] = { providerId: provider.id, model };
      }
    }
    const index = next.providers.findIndex((p) => p.id === provider.id);
    if (index < 0) next.providers.push(provider);
    else next.providers[index] = provider;
    this.commit(next);
    return this.snapshot();
  }
  removeProvider(id: string) {
    if (
      [
        this.state.routing.router,
        this.state.routing.agent,
        ...Object.values(this.state.routing.profiles),
      ].some((s) => s?.providerId === id)
    )
      throw new SettingsError("Provider is in use by a model route", 409);
    const next = structuredClone(this.state);
    next.providers = next.providers.filter((p) => p.id !== id);
    this.commit(next);
    return this.snapshot();
  }
  saveRouting(input: unknown) {
    const routing = RoutingSchema.parse(input);
    if (!!routing.router !== !!routing.agent)
      throw new SettingsError(
        "Configure both Router and default Agent models",
      );
    for (const s of [
      routing.router,
      routing.agent,
      ...Object.values(routing.profiles),
    ])
      if (s && !this.provider(s.providerId).models.includes(s.model))
        throw new SettingsError(`Model ${s.model} is not configured on ${s.providerId}`, 400);
    this.commit({ ...structuredClone(this.state), routing });
    return this.snapshot();
  }
  saveAdapter(name: string, input: unknown) {
    if (!["github", "feishu", "webhook"].includes(name))
      throw new SettingsError("Unknown adapter", 404);
    const patch = input as Record<string, unknown>;
    const current = this.state.adapters[name as keyof AdaptersConfig];
    const merged = { ...current, ...patch } as Record<string, unknown>;
    for (const key of secretFields[name as keyof typeof secretFields])
      if (patch[key] === "" || patch[key] == null)
        merged[key] = (current as Record<string, unknown>)[key];
    const adapters = AdaptersSchema.parse({
      ...this.state.adapters,
      [name]: merged,
    });
    const g = adapters.github,
      f = adapters.feishu,
      w = adapters.webhook;
    // Only explicitly allowed repositories can opt into automatic reviews.
    if (name === "github") {
      const allowed = new Set(g.repos.map(r => r.toLowerCase()));
      g.autoReviewRepos = g.receiveMode === "polling" ? [] : g.autoReviewRepos.filter(r => allowed.has(r.toLowerCase()));
    }
    if (
      f.enabled &&
      f.receiveMode === "websocket" &&
      !/^cli_[0-9a-fA-F]{16}$/.test(f.appId)
    )
      throw new SettingsError(
        "Feishu SDK long connections require a self-built App ID (cli_ followed by 16 hex characters)",
      );
    if (
      g.enabled &&
      g.receiveMode === "polling" &&
      g.repos.some(
        (repo) =>
          !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
          repo.split("/").some((part) => part === "." || part === ".."),
      )
    )
      throw new SettingsError("GitHub repositories must use owner/repo names");
    if (
      g.enabled &&
      (!g.token ||
        !g.repos.length ||
        !g.actors.length ||
        (g.receiveMode === "webhook" && !g.webhookSecret))
    )
      throw new SettingsError(
        "GitHub requires a token and repository and actor allowlists. Webhook mode also requires a signing secret.",
      );
    if (
      f.enabled &&
      (!f.appId ||
        !f.appSecret ||
        !f.chats.length ||
        (f.receiveMode === "webhook" && !f.verificationToken))
    )
      throw new SettingsError(
        "Feishu requires app credentials and allowed chat IDs; Webhook mode also requires a verification token",
      );
    if (w.enabled && (!w.secret || !w.callbackUrl || !w.outboundSecret))
      throw new SettingsError(
        "Webhook requires inbound secret, callback URL and outbound secret",
      );
    this.commit({ ...structuredClone(this.state), adapters });
    return this.snapshot();
  }
  /** Resolve a model chosen on an agent version. The model must already be attached to the provider. */
  resolveSelection(selection: { providerId: string; model: string }): LlmConfig {
    const provider = this.provider(selection.providerId);
    if (!provider.models.includes(selection.model))
      throw new SettingsError(
        `Model ${selection.model} is not configured on provider ${provider.id}`,
      );
    return this.modelConfig(provider, selection.model);
  }
  resolve(owner: "router" | "agent", profile?: string): LlmConfig {
    const route =
      owner === "router"
        ? this.state.routing.router
        : (profile && this.state.routing.profiles[agentProfile(profile)]) ||
          this.state.routing.agent;
    if (!route) throw new SettingsError(`No model configured for ${owner}`);
    return this.modelConfig(this.provider(route.providerId), route.model);
  }

  resolveFallbacks(): LlmConfig[] {
    const out: LlmConfig[] = [];
    for (const ref of this.state.routing.fallback ?? []) {
      try {
        out.push(this.resolveSelection(ref));
      } catch {
        /* skip misconfigured fallback */
      }
    }
    return out;
  }

  private modelConfig(provider: Provider, model: string): LlmConfig {
    const meta = provider.modelConfigs?.[model];
    return {
      provider: provider.id,
      protocol: provider.protocol,
      baseUrl: providerRoot(provider.baseUrl, provider.protocol),
      apiKey: provider.apiKey,
      routerModel: model,
      agentModel: model,
      maxTokens: meta?.maxTokens ?? provider.maxTokens,
      contextWindow: meta?.contextWindow,
      reasoning: meta?.reasoning,
      thinkingLevel: meta?.thinkingLevel,
      inputCostPer1M: meta?.inputCostPer1M,
      outputCostPer1M: meta?.outputCostPer1M,
    };
  }
  get owner(): { username: string; createdAt: string } | null {
    const owner = this.state.owner;
    return owner ? { username: owner.username, createdAt: owner.createdAt } : null;
  }

  /** True once the first-run wizard is done or bypassed for headless installs. */
  get setupCompleted(): boolean {
    return (
      this.state.setup.completed ||
      process.env.OPENSUPERAGENT_SETUP_SKIP === "1"
    );
  }

  get setupSkipped(): string[] {
    return [...this.state.setup.skipped];
  }

  createOwner(username: string, password: string) {
    if (this.state.owner)
      throw new SettingsError("Owner account already exists", 409);
    if (password.length < 8)
      throw new SettingsError("Password must be at least 8 characters");
    if (!/^[a-zA-Z0-9_.-]{1,60}$/.test(username))
      throw new SettingsError("Username must be alphanumeric, dash, dot or underscore");
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(password, salt, 32).toString("hex");
    const next = structuredClone(this.state);
    next.owner = {
      username,
      passwordHash: `scrypt:${salt}:${hash}`,
      createdAt: new Date().toISOString(),
    };
    this.commit(next);
    return this.owner!;
  }

  /** Offline password reset for the CLI; owner must already exist. */
  resetPassword(password: string): void {
    if (!this.state.owner) throw new SettingsError("No owner account", 404);
    if (password.length < 8)
      throw new SettingsError("Password must be at least 8 characters");
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(password, salt, 32).toString("hex");
    const next = structuredClone(this.state);
    next.owner = { ...next.owner!, passwordHash: `scrypt:${salt}:${hash}` };
    next.sessions = [];
    this.commit(next);
  }

  verifyOwner(username: string, password: string): boolean {
    const owner = this.state.owner;
    if (!owner || owner.username !== username) return false;
    const [, salt, hash] = owner.passwordHash.split(":");
    const candidate = scryptSync(password, salt!, 32);
    const expected = Buffer.from(hash!, "hex");
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  }

  createSession(ttlMs = 7 * 24 * 3600 * 1000): { token: string; expiresAt: string } {
    this.pruneSessions();
    const now = Date.now();
    const session = {
      token: randomBytes(32).toString("hex"),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };
    const next = structuredClone(this.state);
    next.sessions.push(session);
    this.commit(next);
    return { token: session.token, expiresAt: session.expiresAt };
  }

  validSession(token: string): boolean {
    if (!token) return false;
    this.pruneSessions();
    return this.state.sessions.some(
      (session) => session.token === token && Date.parse(session.expiresAt) > Date.now(),
    );
  }

  revokeSession(token: string): void {
    const next = structuredClone(this.state);
    next.sessions = next.sessions.filter((session) => session.token !== token);
    this.commit(next);
  }

  private pruneSessions(): void {
    const alive = this.state.sessions.filter(
      (session) => Date.parse(session.expiresAt) > Date.now(),
    );
    if (alive.length !== this.state.sessions.length) {
      const next = structuredClone(this.state);
      next.sessions = alive;
      this.commit(next);
    }
  }

  skipSetup(step: string) {
    step = setupStep(step);
    const next = structuredClone(this.state);
    if (!next.setup.skipped.includes(step)) next.setup.skipped.push(step);
    this.commit(next);
    return { completed: next.setup.completed, skipped: [...next.setup.skipped] };
  }

  completeSetup() {
    if (!this.state.owner)
      throw new SettingsError("Create the owner account first", 409);
    const next = structuredClone(this.state);
    next.setup.completed = true;
    this.commit(next);
    return { completed: true, skipped: [...next.setup.skipped] };
  }

  redact(message: string): string {
    let result = message;
    const secrets = [
      ...this.state.sessions.map((session) => session.token),
      ...this.state.channels.map((c) => (c.config as { token?: string }).token ?? ""),
      ...this.state.providers.map((p) => p.apiKey),
      ...Object.values(this.state.repoSecrets),
      ...this.state.mcpServers.flatMap((s) => [
        ...Object.values(s.env),
        ...Object.values(s.headers),
      ]),
      ...this.state.vaults.flatMap((v) => v.credentials.map((c) => c.value)),
      ...Object.entries(secretFields).flatMap(([name, keys]) =>
        keys.map(
          (key) =>
            (
              this.state.adapters[name as keyof AdaptersConfig] as Record<
                string,
                unknown
              >
            )[key] as string,
        ),
      ),
    ];
    for (const secret of secrets
      .filter((s) => Boolean(s) && s.length >= 4)
      .sort((a, b) => b.length - a.length))
      result = result.split(secret).join("[REDACTED]");
    return result;
  }
  private commit(next: Settings) {
    next.revision = this.state.revision + 1;
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const tmp = `${this.file}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(next, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
    chmodSync(this.file, 0o600);
    this.state = next;
  }
}
