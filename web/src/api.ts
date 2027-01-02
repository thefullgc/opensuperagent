import { t as tr } from "./i18n";
export type TaskStatus =
  | "pending"
  | "active"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";
export interface AgentDefinition {
  id: string;
  description: string;
  systemPrompt: string;
  model: string;
  tools: string[];
  cli?: { allowShell: boolean };
  skills: string[];
  modelSelection?: { providerId: string; model: string };
  mcpServers?: string[];
  canSpawnSubtasks?: boolean;
  environmentId?: string;
  vaultIds?: string[];
  env?: Record<string, string>;
  memoryNamespaces?: string[];
}

export interface CliProbeSpec {
  name: string;
  command: string;
  description?: string;
}

export interface CliProbeResult {
  name: string;
  available: boolean;
  output: string;
  description?: string;
  checkedAt: string;
}

export interface RuntimeProviderCapabilitiesInfo {
  supportsImageBuild: boolean;
  workspaceTransport: "host-shared" | "remote-rpc";
  supportsReadOnlyMount: boolean;
  supportsPauseResume: boolean;
  supportsSnapshots: boolean;
  supportsWarmPool: boolean;
  supportsDeltaInspect: boolean;
  supportsReconcile: boolean;
  isolationLevel: "process" | "container" | "microvm" | "remote-cluster";
}

export interface RuntimeProviderDescriptorInfo {
  kind: string;
  displayName: string;
  capabilities: RuntimeProviderCapabilitiesInfo;
  health: {
    available: boolean;
    version?: string;
    reason?: string;
    metadata?: Record<string, string | number | boolean>;
  };
}

export interface EnvironmentSpec {
  kind: string;
  baseImage: string;
  packages?: { apt?: string[]; pip?: string[]; npm?: string[] };
  setupScript?: string;
  startupScript?: string;
  env?: Record<string, string>;
  cliProbes?: CliProbeSpec[];
  network: {
    policy: "none" | "egress-allowlist" | "intranet" | "full";
    allowDomains?: string[];
    allowCidrs?: string[];
  };
  resources: {
    cpu?: number;
    memoryMb?: number;
    pidsMax?: number;
    diskGb?: number;
  };
  lifecycle: {
    mode: "ephemeral" | "warm-pool" | "persistent";
    idlePauseSec?: number;
    warmPoolSize?: number;
  };
  workerSelector?: Record<string, string>;
  providerConfig?: Record<string, string | number | boolean | string[]>;
}

export interface EnvironmentInfo {
  id: string;
  name: string;
  description: string;
  spec: EnvironmentSpec;
  builtImage: string | null;
  specHash: string | null;
  buildStatus: "idle" | "building" | "ready" | "failed";
  buildLog: string | null;
  lastBuiltAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentPreset {
  id: string;
  name: string;
  description: string;
  spec: EnvironmentSpec;
}

export interface VaultCredentialInfo {
  id: string;
  name: string;
  kind: "env_proxy" | "env_direct" | "secret_file";
  envVar?: string;
  fileName?: string;
  allowDomains: string[];
  headerName?: string;
  configured?: boolean;
  value?: string;
}

export interface VaultInfo {
  id: string;
  name: string;
  description: string;
  scope: "global" | "project" | "agent" | "channel";
  credentials: VaultCredentialInfo[];
  createdAt: string;
  updatedAt: string;
}

export interface SandboxInfo {
  id: string;
  taskId: string;
  environmentId: string;
  provider: string;
  workerId: string | null;
  instanceRef: string | null;
  status: "provisioning" | "running" | "paused" | "stopped" | "failed" | "destroyed";
  image: string | null;
  workspacePath: string;
  vaultIds: string[];
  capabilities: CliProbeResult[];
  lastActiveAt: string;
  restartCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeWorkerInfo {
  id: string;
  name: string;
  mode: "local" | "remote";
  status: "online" | "draining" | "offline";
  labels: Record<string, string>;
  capacity: number;
  activeLeases: number;
  lastHeartbeatAt: string;
  metadata: Record<string, unknown>;
}

export interface WorkerTokenInfo {
  id: string;
  name: string;
  tokenPrefix: string;
  labels: Record<string, string>;
  createdAt: string;
}

export interface RuntimeHealthInfo {
  providers: RuntimeProviderDescriptorInfo[];
  egressProxyPort: number;
  egressCaReady?: boolean;
  environments: number;
  activeSandboxes: number;
  pausedSandboxes: number;
  warmPoolReady?: number;
  onlineWorkers: number;
  queuedWorkItems: number;
}

export interface BlueprintCredentialSpec {
  id: string;
  name: string;
  kind: "env_proxy" | "env_direct" | "secret_file";
  envVar?: string;
  fileName?: string;
  allowDomains: string[];
  requiredHint?: string;
  value?: string;
}

export interface BlueprintVaultSpec {
  mode: "create" | "reuse";
  id: string;
  name: string;
  description: string;
  scope: "global" | "project" | "agent" | "channel";
  credentials: BlueprintCredentialSpec[];
}

export interface AgentBlueprintPlan {
  rationale: string;
  agent: {
    id: string;
    description: string;
    systemPrompt: string;
    model: string;
    tools: ("_read" | "_write" | "_edit" | "_skill")[];
    cli: { allowShell: boolean };
    canSpawnSubtasks?: boolean;
    env?: Record<string, string>;
    memoryNamespaces: string[];
  };
  environment?: {
    mode: "create" | "reuse";
    id: string;
    name: string;
    description: string;
    spec: EnvironmentSpec;
  } | null;
  vaults: BlueprintVaultSpec[];
  skill?: {
    name: string;
    description: string;
    body: string;
  } | null;
  recommendedTriggers: string[];
}

export interface ScenarioBlueprintInfo {
  id: string;
  title: string;
  titleZh: string;
  summary: string;
  summaryZh: string;
  prompt: string;
  promptZh: string;
  tags: string[];
  plan: AgentBlueprintPlan;
}

export interface MemoryEntryInfo {
  id: string;
  namespace: string;
  path: string;
  version: number;
  content: string;
  updatedBy: string | null;
  createdAt: string;
}
export interface Task {
  id: string;
  objective: string;
  definition: AgentDefinition;
  originTriggerId: string;
  workspacePath: string;
  branch: string | null;
  parentTaskId?: string | null;
  repoId?: string | null;
  status: TaskStatus;
  result: {
    outcome: string;
    notice: string;
    summary: string;
    artifacts?: string[];
  } | null;
  createdAt: string;
  updatedAt: string;
  source: string;
  runCount: number;
}
export interface RepositoryInfo {
  id: string;
  name: string;
  url: string;
  defaultBranch: string;
  authMode: "none" | "token" | "ssh";
  secretRef: string | null;
  secretConfigured?: boolean;
  cachePath: string;
  createdAt: string;
  updatedAt: string;
}
export interface ScheduleInfo {
  nextRunAt?: string | null;
  history?: {
    triggerId: string;
    manual: number;
    firedAt: string;
    taskId: string | null;
    agent: string | null;
    status: TaskStatus | "replied";
    notice: string | null;
    delivery: string | null;
    notification: string | null;
    notificationError: string | null;
  }[];
  id: string;
  cron: string;
  objective: string;
  enabled: boolean;
  definition: string | null;
  repoId: string | null;
  notifyThread: string | null;
  lastFiredAt: string | null;
  source: "config" | "db";
  createdAt: string;
  updatedAt: string;
}
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}
export interface McpServerInfo {
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  command?: string;
  args: string[];
  envKeys: string[];
  url?: string;
  headerKeys: string[];
  timeoutMs: number;
  allowedTools: string[];
  createdAt: string;
}
export interface McpServerLiveStatus {
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  state: "disabled" | "idle" | "connected" | "failed";
  tools: McpToolInfo[];
  lastError: string | null;
  lastConnectedAt: string | null;
}
export interface RetentionReport {
  journalDeleted: number;
  blobsDeleted: number;
  operationDirsDeleted: number;
  workspacesCleaned: number;
  ranAt: string;
}
export interface MetricsInfo {
  tokens: {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    byOwner: {
      taskId: string;
      inputTokens: number;
      outputTokens: number;
      runs: number;
    }[];
  };
  tasks: {
    total: number;
    active: number;
    waiting: number;
    pending: number;
    completed: number;
    failed: number;
    cancelled: number;
    subtasks: number;
  };
  mcp: {
    configured: number;
    connected: number;
    tools: number;
    servers: McpServerLiveStatus[];
  };
  schedules: { total: number; enabled: number };
  repositories: { total: number };
  retention: {
    config: {
      journal_days: number;
      completed_task_days: number;
      blob_days: number;
      operation_log_days: number;
      gc_interval_hours: number;
    };
    lastReport: RetentionReport | null;
  };
  generatedAt: string;
}
export interface JournalEvent {
  id: string;
  scope: string;
  kind: string;
  summary: string;
  payload: unknown;
  createdAt: string;
}
export type ChannelInstanceInfo = {
  id: string;
  type: "discord" | "telegram";
  name: string;
  enabled: boolean;
  config: Record<string, unknown>;
  tokenConfigured?: boolean;
  createdAt: string;
};

export type ChannelLiveStatus = {
  type: string;
  name: string;
  enabled: boolean;
  state: "disabled" | "connected" | "failed" | "idle";
  lastError: string | null;
  lastEventAt: string | null;
  receivedEvents: number;
  ignoredEvents: number;
};

export type ChatEntry = {
  routing?: string | null;
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  status: string;
  tasks: { id: string; status: string; definition: string; objective: string }[];
};

export interface Skill {
  name: string;
  description: string;
  updatedAt: string;
}
export interface SkillDetail extends Skill {
  files: {
    path: string;
    content: string;
    truncated: boolean;
  }[];
}
export interface Source {
  id: string;
  configured: boolean;
  transport: string;
  receiveMode?: "websocket" | "webhook" | "polling";
  poll?: { lastSuccess: string | null; error: string | null };
  connectionState?: string;
  implemented?: boolean;
  count: number;
  lastAt: string | null;
}
export interface Run {
  id: string;
  status: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  createdAt: string;
  updatedAt: string;
  inputs: {
    id: string;
    source: string;
    preview: string;
    steer: number;
    threadId?: string | null;
    createdAt?: string;
  }[];
  actions: {
    tool: string;
    toolCallId: string;
    result: unknown;
    createdAt: string;
  }[];
}
export interface RouterTrace extends Omit<Run, "actions"> {
  model?: { provider: string; model: string } | null;
  actions: (Run["actions"][number] & { args: Record<string, unknown> | null; replyText: string | null })[];
  journal: JournalEvent[];
}
export interface Overview {
  inactiveDefinitions: AgentDefinition[];
  tasks: Task[];
  definitions: AgentDefinition[];
  skills: Skill[];
  sources: Source[];
  router: {
    model: string;
    instructions: string;
    runs: Run[];
    queued: number;
    active: boolean;
    journal: JournalEvent[];
  };
  events: JournalEvent[];
  agent: string;
  generatedAt: string;
  stats: {
    total: number;
    active: number;
    open: number;
    completed: number;
    capacity: number;
    runs: number;
    messages: number;
    schedules: number;
    enabledSchedules: number;
    deliveryIssues: number;
    pendingDeliveries: number;
  };
}
export interface DeliveryIssue {
  id: string;
  channel: string;
  target: string;
  content: string;
  status: "unknown" | "failed";
  lastError: string | null;
  updatedAt: string;
}
export interface InboundMessage {
  id: string;
  source: string;
  preview: string;
  status: string;
  threadId: string | null;
  actorId: string | null;
  externalId: string;
  createdAt: string;
  replies: { id: string; status: string; createdAt: string; kind: string }[];
  routes: {
    mode: string;
    target: string;
    status: string;
    runId: string | null;
  }[];
}
export interface TaskFlow {
  task: Task;
  origin: InboundMessage | null;
  runs: Run[];
  routerRuns: Run[];
  journal: JournalEvent[];
  subscriptions: {
    threadId: string;
  }[];
  operations: {
    id: string;
    cmd: string;
    status: string;
    exitCode: number | null;
  }[];
  deliveries: {
    id: string;
    channel: string;
    target: string;
    content: string;
    status: string;
    createdAt: string;
  }[];
  subtasks?: Task[];
  sandbox?: SandboxInfo | null;
}
export interface HealthQueue {
  pending: number;
  oldestSeconds: number;
}
export interface HealthInfo {
  status: "ok" | "degraded" | "attention" | "unconfigured";
  queues: {
    router: HealthQueue;
    agents: HealthQueue;
    deliveries: HealthQueue;
  };
  errors: {
    lastHour: number;
    recent: { scope: string; summary: string; createdAt: string }[];
  };
  routing: { router: string | null; agent: string | null };
}
export interface SystemInfo {
  version?: string;
  repository?: string;
  dataRoot: string;
  listen: string;
  maxActiveTasks: number;
  activeTasks: number;
  openTasks: number;
  unknownOps: number;
  pendingDeliveries: number;
  definitions: number;
  skills: number;
  agent: string;
  runtime?: RuntimeHealthInfo;
  health?: HealthInfo;
}
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export function getToken() {
  return localStorage.getItem("osa-token") ?? "";
}
export function setToken(token: string) {
  if (token) localStorage.setItem("osa-token", token);
  else localStorage.removeItem("osa-token");
}
async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
    };
    throw new ApiError(
      res.status,
      body.error ||
        (res.status === 401
          ? tr("api.tokenRequired")
          : tr("api.requestFailed", { v0: res.status })),
    );
  }
  return res.json() as Promise<T>;
}
export interface ProviderConfig {
  id: string;
  name: string;
  protocol: "openai-compatible" | "anthropic";
  baseUrl: string;
  models: string[];
  maxTokens: number;
  apiKeyConfigured: boolean;
}
export interface ModelSelection {
  providerId: string;
  model: string;
}
export interface ModelRouting {
  router: ModelSelection | null;
  agent: ModelSelection | null;
  profiles: Record<string, ModelSelection>;
}
export interface RuntimeSettings {
  revision: number;
  providers: ProviderConfig[];
  routing: ModelRouting;
  adapters: Record<
    "github" | "feishu" | "webhook" | "discord" | "telegram",
    Record<string, string | boolean | string[]>
  >;
  mcpServers?: McpServerInfo[];
}
export interface FeishuConnectionStatus {
  mode: "websocket" | "webhook";
  enabled: boolean;
  state:
    | "disabled"
    | "webhook"
    | "idle"
    | "connecting"
    | "connected"
    | "reconnecting"
    | "failed";
  reconnectAttempts: number;
  lastConnectAt: string | null;
  lastError: string | null;
  lastEventAt: string | null;
  receivedEvents: number;
  ignoredEvents: number;
}
export interface SetupStatus {
  completed: boolean;
  skipped: string[];
  hasOwner: boolean;
  ready: boolean;
}
export const api = {
  setupStatus: () => req<SetupStatus>("/api/setup/status"),
  setupAccount: (account: { username: string; password: string }) =>
    req<{ token: string; expiresAt: string }>("/api/setup/account", {
      method: "POST",
      body: JSON.stringify(account),
    }),
  setupSkip: (step: string) =>
    req<{ completed: boolean; skipped: string[] }>("/api/setup/skip", {
      method: "POST",
      body: JSON.stringify({ step }),
    }),
  setupComplete: () =>
    req<{ completed: boolean }>("/api/setup/complete", {
      method: "POST",
      body: "{}",
    }),
  login: (credentials: { username: string; password: string }) =>
    req<{ token: string; expiresAt: string }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(credentials),
    }),
  logout: () => req<{ ok: boolean }>("/api/auth/logout", { method: "POST", body: "{}" }),
  authMe: () => req<{ owner: { username: string; createdAt: string } | null }>("/api/auth/me"),
  seedCatalog: () =>
    req<{
      definitions: { id: string; description: string; skills: string[]; shell: boolean; delegate: boolean }[];
      skills: { name: string; description: string }[];
    }>("/api/seed/catalog"),
  importSeed: (selection: { definitions?: string[]; skills?: string[]; onlyMissing?: boolean }) =>
    req<{ definitions: string[]; skills: string[] }>("/api/seed/catalog", {
      method: "POST",
      body: JSON.stringify(selection),
    }),
  resolveDelivery: (id: string, status: "sent" | "failed") =>
    req(`/api/deliveries/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }),
  settings: () => req<RuntimeSettings>("/api/settings"),
  saveProvider: (
    provider: Omit<ProviderConfig, "apiKeyConfigured"> & {
      apiKey: string;
      initialModels?: { router: string; agent: string };
      clearApiKey?: boolean;
      createOnly?: boolean;
    },
  ) =>
    req<RuntimeSettings>("/api/settings/providers", {
      method: "PUT",
      body: JSON.stringify(provider),
    }),
  deleteProvider: (id: string) =>
    req<RuntimeSettings>(`/api/settings/providers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  saveRouting: (routing: ModelRouting) =>
    req<RuntimeSettings>("/api/settings/routing", {
      method: "PUT",
      body: JSON.stringify(routing),
    }),
  saveDefinition: (
    id: string,
    definition: Omit<AgentDefinition, "id" | "modelSelection"> & {
      modelSelection?: { providerId: string; model: string } | null;
    },
  ) =>
    req<{ definitions: AgentDefinition[] }>(
      `/api/definitions/${encodeURIComponent(id)}`,
      { method: "PUT", body: JSON.stringify(definition) },
    ),
  skillDetail: (name: string) =>
    req<SkillDetail>(`/api/skills/${encodeURIComponent(name)}`),
  saveSkill: (name: string, skill: { description: string; body: string; agentIds?: string[] }) =>
    req<{ skills: Skill[] }>(`/api/skills/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(skill),
    }),
  deleteSkill: (name: string) =>
    req<{ skills: Skill[] }>(`/api/skills/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  deleteDefinition: (id: string) =>
    req<{ definitions: AgentDefinition[] }>(
      `/api/definitions/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  probeProvider: (probe: {
    protocol: string;
    baseUrl: string;
    apiKey?: string;
    providerId?: string;
    model?: string;
    action: "models" | "test";
  }) =>
    req<{ models: string[] } & { ok?: boolean; latencyMs?: number; model?: string }>(
      "/api/settings/probe",
      { method: "POST", body: JSON.stringify(probe) },
    ),
  providerModels: (id: string) =>
    req<{
      models: string[];
    }>(`/api/settings/providers/${encodeURIComponent(id)}/models`, {
      method: "POST",
      body: "{}",
    }),
  testProvider: (id: string, model: string) =>
    req<{
      ok: boolean;
      latencyMs: number;
      model: string;
    }>(`/api/settings/providers/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify({ model }),
    }),
  saveAdapter: (id: string, config: Record<string, unknown>) =>
    req<RuntimeSettings>(`/api/settings/adapters/${id}`, {
      method: "PUT",
      body: JSON.stringify(config),
    }),
  testAdapter: (id: string) =>
    req<{
      ok: boolean;
      latencyMs: number;
      chats?: {
        id: string;
        name: string;
      }[];
      hasMore?: boolean;
      warning?: string;
      detail?: string;
    }>(`/api/settings/adapters/${id}/test`, { method: "POST", body: "{}" }),
  overview: () => req<Overview>("/api/overview"),
  routerTrace: (id: string, signal?: AbortSignal) => req<RouterTrace>(`/api/router/runs/${encodeURIComponent(id)}`, { signal }),
  changes: (id: string) =>
    req<{ status: string; diff: string; base: string }>(`/api/tasks/${encodeURIComponent(id)}/changes`),
  flow: (id: string) =>
    req<TaskFlow>(`/api/tasks/${encodeURIComponent(id)}/flow`),
  skill: (name: string) =>
    req<SkillDetail>(`/api/skills/${encodeURIComponent(name)}`),
  deliveryIssues: (offset = 0) =>
    req<{ deliveries: DeliveryIssue[] }>(`/api/deliveries/issues?offset=${offset}`),
  retryDelivery: (id: string, updatedAt: string) =>
    req(`/api/deliveries/${encodeURIComponent(id)}/retry`, {
      method: "POST", body: JSON.stringify({ updatedAt }),
    }),
  messages: (source = "", offset = 0, search = "") =>
    req<{
      total: number;
      messages: InboundMessage[];
    }>(`/api/messages?source=${encodeURIComponent(source)}&offset=${offset}&q=${encodeURIComponent(search)}`),
  feishuStatus: () =>
    req<FeishuConnectionStatus>("/api/settings/adapters/feishu/status"),
  channels: () =>
    req<{ channels: ChannelInstanceInfo[]; status: Record<string, ChannelLiveStatus> }>(
      "/api/channels",
    ),
  saveChannel: (
    id: string | null,
    input: {
      type: "discord" | "telegram";
      name: string;
      enabled: boolean;
      config: Record<string, unknown>;
    },
  ) =>
    req<ChannelInstanceInfo>(id ? `/api/channels/${id}` : "/api/channels", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify(input),
    }),
  deleteChannel: (id: string) =>
    req<{ ok: boolean }>(`/api/channels/${id}`, { method: "DELETE" }),
  probeChannel: (type: "discord" | "telegram", token: string) =>
    req<{ ok: boolean; detail: string; latencyMs: number }>("/api/channels/probe", {
      method: "POST",
      body: JSON.stringify({ type, token }),
    }),
  testChannel: (id: string) =>
    req<{ ok: boolean; detail?: string; latencyMs: number }>(
      `/api/channels/${id}/test`,
      { method: "POST", body: "{}" },
    ),
  reconnectChannelInstance: (id: string) =>
    req<ChannelLiveStatus>(`/api/channels/${id}/reconnect`, {
      method: "POST",
      body: "{}",
    }),
  channelStatus: (id: "discord" | "telegram") =>
    req<{
      enabled: boolean;
      state: string;
      lastError: string | null;
      lastEventAt: string | null;
      receivedEvents: number;
      ignoredEvents: number;
    }>(`/api/settings/adapters/${id}/status`),
  reconnectChannel: (id: "discord" | "telegram") =>
    req<{ state: string }>(`/api/settings/adapters/${id}/reconnect`, {
      method: "POST",
      body: "{}",
    }),
  reconnectFeishu: () =>
    req<FeishuConnectionStatus>("/api/settings/adapters/feishu/reconnect", {
      method: "POST",
      body: "{}",
    }),
  consoleChat: (offset = 0) =>
    req<{ entries: ChatEntry[]; routerActive: boolean }>(
      `/api/console/chat?offset=${offset}`,
    ),
  createTask: (text: string, definition?: string) =>
    req("/api/tasks", { method: "POST", body: JSON.stringify({ text, definition }) }),
  routerMessage: (text: string) =>
    req("/api/router/messages", {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  message: (id: string, text: string, steer = false) =>
    req(`/api/tasks/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text, steer }),
    }),
  stop: (id: string) =>
    req(`/api/tasks/${id}/stop`, { method: "POST", body: "{}" }),
  system: () => req<SystemInfo>("/api/system"),
  metrics: () => req<MetricsInfo>("/api/metrics"),
  runGc: () => req<RetentionReport>("/api/system/gc", { method: "POST", body: "{}" }),
  repos: () => req<{ repositories: RepositoryInfo[] }>("/api/repos"),
  saveRepo: (
    id: string,
    input: {
      name: string;
      url: string;
      defaultBranch: string;
      authMode: "none" | "token" | "ssh";
      secret?: string;
    },
  ) =>
    req<{ repository: RepositoryInfo }>(`/api/repos/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteRepo: (id: string) =>
    req<{ ok: boolean }>(`/api/repos/${encodeURIComponent(id)}`, { method: "DELETE" }),
  syncRepo: (id: string) =>
    req<{ ok: boolean; cachePath: string; latencyMs: number }>(
      `/api/repos/${encodeURIComponent(id)}/sync`,
      { method: "POST", body: "{}" },
    ),
  schedules: () => req<{ schedules: ScheduleInfo[]; targets: { id: string; source: string }[]; ready: boolean }>("/api/schedules"),
  saveSchedule: (
    id: string,
    input: {
      notifyThread?: string | null;
      cron: string;
      objective: string;
      enabled: boolean;
      definition?: string | null;
      repoId?: string | null;
    },
  ) =>
    req<{ schedule: ScheduleInfo; schedules: ScheduleInfo[] }>(
      `/api/schedules/${encodeURIComponent(id)}`,
      { method: "PUT", body: JSON.stringify(input) },
    ),
  deleteSchedule: (id: string) =>
    req<{ ok: boolean; schedules: ScheduleInfo[] }>(
      `/api/schedules/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  runSchedule: (id: string) =>
    req<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
      body: "{}",
    }),
  mcpServers: () =>
    req<{ servers: McpServerInfo[]; status: McpServerLiveStatus[] }>(
      "/api/mcp/servers",
    ),
  saveMcpServer: (
    id: string,
    input: {
      name: string;
      transport: "stdio" | "http";
      enabled: boolean;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      headers?: Record<string, string>;
      timeoutMs?: number;
      allowedTools?: string[];
      agentIds?: string[];
    },
  ) =>
    req<{ servers: McpServerInfo[]; status: McpServerLiveStatus[] }>(
      `/api/mcp/servers/${encodeURIComponent(id)}`,
      { method: "PUT", body: JSON.stringify(input) },
    ),
  deleteMcpServer: (id: string) =>
    req<{ ok: boolean; servers: McpServerInfo[]; status: McpServerLiveStatus[] }>(
      `/api/mcp/servers/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  testMcpServer: (id: string) =>
    req<{ ok: boolean; tools: McpToolInfo[]; latencyMs: number }>(
      `/api/mcp/servers/${encodeURIComponent(id)}/test`,
      { method: "POST", body: "{}" },
    ),
  // --- Runtime Environments, Vaults, Sandboxes, HA Workers & Memory ---
  environments: () =>
    req<{
      environments: EnvironmentInfo[];
      presets: EnvironmentPreset[];
      health: RuntimeHealthInfo;
    }>("/api/environments"),
  saveEnvironment: (
    id: string,
    input: {
      name: string;
      description: string;
      spec: EnvironmentSpec;
      agentIds?: string[];
    },
  ) =>
    req<{ environment: EnvironmentInfo; environments: EnvironmentInfo[] }>(
      `/api/environments/${encodeURIComponent(id)}`,
      { method: "PUT", body: JSON.stringify(input) },
    ),
  deleteEnvironment: (id: string) =>
    req<{ ok: boolean; environments: EnvironmentInfo[] }>(
      `/api/environments/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  buildEnvironment: (id: string, force = false) =>
    req<{ environment: EnvironmentInfo }>(
      `/api/environments/${encodeURIComponent(id)}/build`,
      { method: "POST", body: JSON.stringify({ force }) },
    ),
  environmentDockerfile: (id: string) =>
    req<{ dockerfile: string }>(
      `/api/environments/${encodeURIComponent(id)}/dockerfile`,
    ),
  vaults: () => req<{ vaults: VaultInfo[] }>("/api/vaults"),
  saveVault: (
    id: string,
    input: Omit<VaultInfo, "id" | "createdAt" | "updatedAt"> & { agentIds?: string[] },
  ) =>
    req<{ vaults: VaultInfo[] }>(`/api/vaults/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteVault: (id: string) =>
    req<{ ok: boolean; vaults: VaultInfo[] }>(
      `/api/vaults/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  sandboxes: () =>
    req<{ sandboxes: SandboxInfo[]; health: RuntimeHealthInfo }>("/api/sandboxes"),
  pauseSandbox: (id: string) =>
    req<{ sandbox: SandboxInfo }>(
      `/api/sandboxes/${encodeURIComponent(id)}/pause`,
      { method: "POST", body: "{}" },
    ),
  resumeSandbox: (id: string) =>
    req<{ sandbox: SandboxInfo }>(
      `/api/sandboxes/${encodeURIComponent(id)}/resume`,
      { method: "POST", body: "{}" },
    ),
  destroySandbox: (id: string) =>
    req<{ ok: boolean }>(`/api/sandboxes/${encodeURIComponent(id)}/destroy`, {
      method: "POST",
      body: "{}",
    }),
  execSandbox: (id: string, command: string) =>
    req<{ exitCode: number | null; timedOut: boolean; output: string }>(
      `/api/sandboxes/${encodeURIComponent(id)}/exec`,
      { method: "POST", body: JSON.stringify({ command }) },
    ),
  sandboxDelta: (id: string) =>
    req<{ diffSummary: string[]; installedBins: string[] }>(
      `/api/sandboxes/${encodeURIComponent(id)}/delta`,
    ),
  promoteSandboxDelta: (
    id: string,
    input: {
      packages?: { apt?: string[]; pip?: string[]; npm?: string[] };
      setupSnippet?: string;
      rebuild?: boolean;
    },
  ) =>
    req<{ environment: EnvironmentInfo; dockerfile: string; buildError?: string }>(
      `/api/sandboxes/${encodeURIComponent(id)}/promote`,
      { method: "POST", body: JSON.stringify(input) },
    ),
  agentBlueprints: () =>
    req<{
      blueprints: ScenarioBlueprintInfo[];
      providers: RuntimeProviderDescriptorInfo[];
    }>("/api/agents/blueprints"),
  runtimeProviders: () =>
    req<{ providers: RuntimeProviderDescriptorInfo[] }>("/api/runtime/providers"),
  architectPlan: (input: {
    prompt?: string;
    blueprintId?: string;
    locale?: "en" | "zh";
    currentPlan?: AgentBlueprintPlan;
  }) =>
    req<{
      plan: AgentBlueprintPlan;
      source: "llm" | "heuristic" | "blueprint";
      dockerfile: string | null;
      warnings: string[];
    }>("/api/agents/architect/plan", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  architectApply: (input: { plan: AgentBlueprintPlan; buildImage?: boolean }) =>
    req<{
      ok: boolean;
      agentId: string;
      environmentId: string | null;
      skillName: string | null;
      attachedVaultIds: string[];
      skippedVaults: string[];
      buildStatus: string | null;
      buildError: string | null;
    }>("/api/agents/architect/apply", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  runtimeWorkers: () =>
    req<{
      workers: RuntimeWorkerInfo[];
      tokens: WorkerTokenInfo[];
      health: RuntimeHealthInfo;
    }>("/api/runtime/workers"),
  createWorkerToken: (name: string, labels: Record<string, string>) =>
    req<{ record: WorkerTokenInfo; token: string }>(
      "/api/runtime/worker-tokens",
      { method: "POST", body: JSON.stringify({ name, labels }) },
    ),
  deleteWorkerToken: (id: string) =>
    req<{ ok: boolean; tokens: WorkerTokenInfo[] }>(
      `/api/runtime/worker-tokens/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  deleteWorker: (id: string) =>
    req<{ ok: boolean }>(`/api/runtime/workers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  memory: (namespace?: string) =>
    req<{ entries: MemoryEntryInfo[] }>(
      namespace
        ? `/api/memory?namespace=${encodeURIComponent(namespace)}`
        : "/api/memory",
    ),
  saveMemory: (input: { namespace: string; path: string; content: string }) =>
    req<{ entry: MemoryEntryInfo }>("/api/memory", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteMemory: (input: { namespace: string; path: string }) =>
    req<{ ok: boolean }>("/api/memory", {
      method: "DELETE",
      body: JSON.stringify(input),
    }),
};
// Polling also covers state changes without journal events and authenticated deployments.
export function subscribeEvents(
  onEvent: () => void,
  onState: (connected: boolean) => void,
): () => void {
  const token = getToken();
  const es = new EventSource(
    token ? `/api/events?token=${encodeURIComponent(token)}` : "/api/events",
  );
  es.addEventListener("ready", () => {
    onState(true);
    onEvent();
  });
  es.addEventListener("journal", onEvent);
  es.addEventListener("tasks", onEvent);
  es.onerror = () => onState(false);
  return () => es.close();
}
