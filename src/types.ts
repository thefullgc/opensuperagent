/** Shared domain types. All of these are persisted in state.sqlite. */

export type TriggerStatus = "pending" | "routed" | "ignored";
export type TaskStatus =
  | "pending"
  | "active"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";
export type RunStatus =
  | "pending"
  | "submitted"
  | "completed"
  | "aborted"
  | "failed";
export type SubscriptionRole = "executor" | "observer";
export type InboxMode = "execute" | "observe";
export type InboxStatus =
  | "pending"
  | "accepted"
  | "done"
  | "cancelled"
  | "observed";
export type OperationStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unknown";
export type DeliveryStatus =
  | "sending"
  | "pending"
  | "sent"
  | "failed"
  | "unknown";
export type SubmitOutcome = "completed" | "failed" | "needs_input";

export type SourceKind =
  | "console"
  | "feishu"
  | "github"
  | "webhook"
  | "discord"
  | "telegram"
  | "system";

export interface ModelSelection {
  providerId: string;
  model: string;
}

export interface AgentDefinitionSpec {
  id: string;
  description: string;
  systemPrompt: string;
  model: string;
  /** Allowed native CLI commands; cli and task commands are always registered. */
  tools: string[];
  /** Policy for Pizza's native CLI; underscore commands share one tool. */
  cli?: { allowShell: boolean };
  skills: string[];
  /**
   * Provider/model override. When set, runs use it instead of resolving
   * `model` as a routing profile.
   */
  modelSelection?: ModelSelection;
  /** MCP server IDs mounted onto this Agent via the native `_mcp` CLI command. */
  mcpServers?: string[];
  /** When true, Agent may spawn & manage child subtasks via `_subtask`. */
  canSpawnSubtasks?: boolean;
  /** Isolated execution Environment profile ID. Omit to use instance default backend. */
  environmentId?: string;
  /** Vault IDs mounted to this Agent's runtime (credentials stay out of images/logs). */
  vaultIds?: string[];
  /** Non-secret Agent-level environment variable overrides merged on top of Environment env. */
  env?: Record<string, string>;
  /** Cross-session Memory Store namespaces accessible via `_memory`. */
  memoryNamespaces?: string[];
}

// --- Runtime Environments, Sandboxes, Workers & Memory Store ---

/** Built-in ("docker", "remote") and extensible ("k8s", "microvm", custom) runtime provider kinds. */
export type EnvironmentKind = "docker" | "remote" | "k8s" | "microvm" | (string & {});
export type ProviderConfigValue = string | number | boolean | string[];
export type NetworkPolicy = "none" | "egress-allowlist" | "intranet" | "full";
export type LifecycleMode = "ephemeral" | "warm-pool" | "persistent";
export type EnvironmentBuildStatus = "idle" | "building" | "ready" | "failed";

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

export interface EnvironmentPackages {
  apt?: string[];
  pip?: string[];
  npm?: string[];
}

export interface EnvironmentNetworkConfig {
  policy: NetworkPolicy;
  allowDomains?: string[];
  allowCidrs?: string[];
}

export interface EnvironmentResourceLimits {
  cpu?: number;
  memoryMb?: number;
  pidsMax?: number;
  diskGb?: number;
}

export interface EnvironmentLifecycleConfig {
  mode: LifecycleMode;
  idlePauseSec?: number;
  warmPoolSize?: number;
}

export interface EnvironmentSpec {
  kind: EnvironmentKind;
  baseImage: string;
  packages?: EnvironmentPackages;
  /** Runs once when building/caching the environment image. */
  setupScript?: string;
  /** Runs every time a sandbox boots or resumes from pause. */
  startupScript?: string;
  /** Non-secret environment variables injected into the runtime. */
  env?: Record<string, string>;
  /** Probes executed on sandbox boot to inject verified CLI availability into prompts. */
  cliProbes?: CliProbeSpec[];
  network: EnvironmentNetworkConfig;
  resources: EnvironmentResourceLimits;
  lifecycle: EnvironmentLifecycleConfig;
  /** Labels required on remote osa-worker nodes (e.g. { zone: "prod-vpc", gpu: "true" }). */
  workerSelector?: Record<string, string>;
  /** Provider-specific knobs (e.g. Docker runtimeClass=kata/runsc, K8s namespace/serviceAccount, MicroVM kernel/virtiofs). */
  providerConfig?: Record<string, ProviderConfigValue>;
}

export interface EnvironmentRecord {
  id: string;
  name: string;
  description: string;
  spec: EnvironmentSpec;
  builtImage: string | null;
  specHash: string | null;
  buildStatus: EnvironmentBuildStatus;
  buildLog: string | null;
  lastBuiltAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SandboxStatus =
  | "provisioning"
  | "running"
  | "paused"
  | "stopped"
  | "failed"
  | "destroyed";

export interface SandboxRecord {
  id: string;
  taskId: string;
  environmentId: string;
  provider: EnvironmentKind | "inprocess";
  workerId: string | null;
  /** Opaque provider instance handle (Docker container ID, K8s `ns/pod`, MicroVM ID, etc.). */
  instanceRef: string | null;
  status: SandboxStatus;
  image: string | null;
  workspacePath: string;
  vaultIds: string[];
  capabilities: CliProbeResult[];
  leaseExpiresAt: string | null;
  lastActiveAt: string;
  restartCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type RuntimeWorkerStatus = "online" | "draining" | "offline";

export interface RuntimeWorkerRecord {
  id: string;
  name: string;
  mode: "local" | "remote";
  status: RuntimeWorkerStatus;
  labels: Record<string, string>;
  capacity: number;
  activeLeases: number;
  lastHeartbeatAt: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export type WorkItemKind =
  | "provision"
  | "exec"
  | "fs_read"
  | "fs_write"
  | "fs_edit"
  | "probe"
  | "pause"
  | "resume"
  | "destroy";

export type WorkItemStatus =
  | "queued"
  | "leased"
  | "completed"
  | "failed"
  | "cancelled";

export interface WorkItemRecord {
  id: string;
  sandboxId: string;
  taskId: string;
  environmentId: string;
  kind: WorkItemKind;
  payload: Record<string, unknown>;
  status: WorkItemStatus;
  workerId: string | null;
  leaseExpiresAt: string | null;
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryEntry {
  id: string;
  namespace: string;
  path: string;
  version: number;
  content: string;
  updatedBy: string | null;
  createdAt: string;
}

export interface Trigger {
  id: string;
  source: SourceKind | string;
  externalId: string;
  threadId: string | null;
  actorId: string | null;
  payloadRef: string;
  preview: string;
  status: TriggerStatus;
  createdAt: string;
}

export type ThreadStatus = "active" | "archived";

export interface Thread {
  id: string;
  source: string;
  externalKey: string;
  status: ThreadStatus;
  ownerTaskId: string | null;
  lastSeq: number;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadEvent {
  id: string;
  threadId: string;
  seq: number;
  triggerId: string | null;
  kind: string;
  summary: string;
  payloadRef: string | null;
  createdAt: string;
}

export interface Task {
  id: string;
  ownerId: string;
  objective: string;
  definition: AgentDefinitionSpec;
  originTriggerId: string;
  workspacePath: string;
  branch: string | null;
  status: TaskStatus;
  result: TaskResult | null;
  parentTaskId?: string | null;
  repoId?: string | null;
  metadata?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export type RepoAuthMode = "none" | "token" | "ssh";

export interface RepositoryRecord {
  id: string;
  name: string;
  url: string;
  defaultBranch: string;
  authMode: RepoAuthMode;
  secretRef: string | null;
  cachePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleRecord {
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

export interface TaskResult {
  outcome: SubmitOutcome;
  notice: string;
  summary: string;
  artifacts?: string[];
}

export interface SessionRow {
  id: string;
  owner: string; // 'router' | task_id
  eventsPath: string;
  createdAt: string;
}

export interface Run {
  id: string;
  sessionId: string;
  status: RunStatus;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface InboxItem {
  id: string;
  target: string; // 'router' | task_id
  triggerId: string;
  steer: boolean;
  mode: InboxMode;
  status: InboxStatus;
  runId: string | null;
  createdAt: string;
}

export interface ToolAction {
  sessionId: string;
  toolCallId: string;
  runId: string;
  tool: string;
  result: unknown;
  createdAt: string;
}

export interface Operation {
  id: string;
  taskId: string;
  cmd: string;
  status: OperationStatus;
  pgid: number | null;
  procStartTime: string | null;
  deadlineAt: string | null;
  logPath: string | null;
  exitCode: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface Delivery {
  id: string;
  idempotencyKey: string;
  channel: string;
  target: string;
  content: string;
  status: DeliveryStatus;
  externalMessageId: string | null;
  attempts?: number;
  nextRetryAt?: string | null;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SkillMeta {
  name: string;
  description: string;
  updatedAt: string;
}

export interface SkillFile {
  skillName: string;
  path: string;
  content: Buffer;
  mode: number;
}

export interface IngressInput {
  source: SourceKind | string;
  externalId: string;
  threadId?: string | null;
  actorId?: string | null;
  preview: string;
  /** Full payload written under blobs/; stored as payload_ref. */
  payload: unknown;
  /** Console may target a specific task. */
  taskId?: string | null;
  steer?: boolean;
  /** Control command, e.g. stop. */
  control?: { kind: "stop"; taskId: string } | null;
}
