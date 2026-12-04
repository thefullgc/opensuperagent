import type { FacadeFactory } from "../../session/manager.js";

/** 与 Pizza BashOperations.exec 对齐的宿主侧契约。 */
export type ShellSource = "cli" | "operation";

export interface ShellExecRequest {
  taskId: string;
  /** cli：Pizza 命令表的 shell 回退。operation：CommandRunner。不要糊成一种。 */
  source: ShellSource;
  command: string;
  cwd: string;
  /**
   * 毫秒。cli 路径上由 Pizza 在挂钩前填好（省略则为 600000，0 表示不限时）。
   * operation 路径上由 CommandRunner 按 exec_timeout_sec / deadline 解析后再传入。
   */
  timeoutMs?: number;
  signal?: AbortSignal;
  onData(chunk: Buffer): void;
  /**
   * spawn 成功后、返回的 Promise 挂起之前同步调用。
   * CommandRunner 用它在 startBackground 返回前写下 operations.pgid，
   * 并在 stop 时向该进程组发信号。cli 不使用。
   */
  onSpawn?(pid: number): void;
  /** source 为 operation 时，调用方已经插入 operations 行。 */
  operationId?: string;
}

export interface ShellExecResult {
  exitCode: number | null;
  /**
   * operation 路径上子进程 close 的信号。cli 由 Pizza 把超时和取消抛成错误，不填。
   * 缺省时调用方按未知信号处理。
   */
  signal?: NodeJS.Signals | null;
  /** operation 路径上因 timeoutMs 杀掉进程时为 true，CommandRunner 据此把状态写成 failed。 */
  timedOut?: boolean;
}

export interface ShellExecutor {
  exec(request: ShellExecRequest): Promise<ShellExecResult>;
}

export interface BackendReport {
  id: string;
  available: boolean;
  /** 人能读的原因。available 为 true 时为空数组。 */
  reasons: string[];
  details?: Record<string, string>;
}

/** 选择 / 预检阶段。带 BackendReport。不要和 SANDBOX_START 共用一个字符串。 */
export class BackendSelectionError extends Error {
  readonly code = "BACKEND_SELECTION" as const;
  constructor(readonly report: BackendReport) {
    super(
      `Execution backend ${report.id} is unavailable: ${report.reasons.join("; ")}`,
    );
    this.name = "BackendSelectionError";
  }
}

/** 单次 exec 或 Phase 2 RPC 的沙箱搭建失败。作为工具失败返回。 */
export class SandboxStartError extends Error {
  readonly code = "SANDBOX_START" as const;
  readonly rpcCode = 1001;
  constructor(
    readonly taskId: string,
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(`SANDBOX_START task=${taskId}: ${reason}`);
    this.name = "SandboxStartError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export interface ExecutionBackend {
  readonly id: string;
  /** required 为 true 时，不可用必须 throw BackendSelectionError，不能改口返回别的后端。 */
  preflight(options: { required: boolean }): Promise<BackendReport>;
  /**
   * Phase 1。createPizzaFacadeFactory（source: "cli"）和 CommandRunner
   * （source: "operation"）都只调用它。接口丢掉调用方传来的环境变量，
   * 各实现按 source 和后端 id 自己决定 env 与 shell 二进制。
   */
  shell(): ShellExecutor;
  /**
   * 返回的工厂由 SessionManager 使用。
   * 单进程后端返回 createPizzaFacadeFactory。
   * bwrap 在 Phase 2 对 Worker 返回 RPC 代理；Router / Watchdog 仍由进程内工厂创建。
   */
  facadeFactory(): FacadeFactory;
  /** 停掉一个 Task 名下的沙箱进程树。单进程后端杀自己跟踪的子进程。 */
  killScope(taskId: string, reason: string): Promise<void>;
  close(): Promise<void>;
}

export interface BackendFactory {
  id: string;
  create(config: import("../../config.js").AppConfig): ExecutionBackend;
}
