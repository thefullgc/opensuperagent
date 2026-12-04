import {
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

const CGROUP_FS = "/sys/fs/cgroup";

export interface CgroupLimits {
  /** cgroupfs memory.max, in bytes. */
  memoryBytes: string;
  /** cgroupfs cpu.max (`quota period` microseconds). */
  cpuMax: string;
  pidsMax: string;
  /** systemd MemoryMax= value, for example `512M`. */
  memoryMaxSystemd: string;
  /** systemd CPUQuota= value, for example `50%`. */
  cpuQuotaSystemd: string;
}

export interface SubtreePlacement {
  kind: "subtree";
  root: string;
  limits: CgroupLimits;
  /** Controllers that accepted a write during discovery. Always includes memory. */
  controllers: string;
}

export interface SystemdPlacement {
  kind: "systemd";
  limits: CgroupLimits;
}

export type CgroupPlacement =
  | { kind: "off" }
  | SubtreePlacement
  | SystemdPlacement;

export function parseMemoryMax(value: string): string {
  const match = /^(\d+)([KMG])?$/.exec(value);
  if (!match) throw new Error(`invalid memory_max ${value}`);
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier =
    unit === "G" ? 1024 ** 3 : unit === "M" ? 1024 ** 2 : unit === "K" ? 1024 : 1;
  return String(amount * multiplier);
}

export function formatCpuMax(percent: number): string {
  const period = 100_000;
  const quota = Math.max(1, Math.round((percent / 100) * period));
  return `${quota} ${period}`;
}

export function limitsFrom(input: {
  memoryMax: string;
  cpuQuotaPercent: number;
  pidsMax: number;
}): CgroupLimits {
  return {
    memoryBytes: parseMemoryMax(input.memoryMax),
    cpuMax: formatCpuMax(input.cpuQuotaPercent),
    pidsMax: String(input.pidsMax),
    memoryMaxSystemd: input.memoryMax,
    cpuQuotaSystemd: `${input.cpuQuotaPercent}%`,
  };
}

export function sanitizeTaskId(taskId: string): string {
  const cleaned = taskId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
  return cleaned.length > 0 ? cleaned : "task";
}

export function selfCgroupDir(): string | null {
  try {
    const text = readFileSync("/proc/self/cgroup", "utf8");
    const line = text.split("\n").find((entry) => entry.startsWith("0::"));
    if (!line) return null;
    const rel = line.slice("0::".length);
    const suffix = rel.startsWith("/") ? rel.slice(1) : rel;
    return join(CGROUP_FS, suffix);
  } catch {
    return null;
  }
}

export function cgroupCandidates(): string[] {
  const self = selfCgroupDir();
  const candidates: string[] = [];
  if (self) {
    const parent = dirname(self);
    if (parent.startsWith(CGROUP_FS) && parent !== self) candidates.push(parent);
    candidates.push(self);
  }
  const named = join(CGROUP_FS, "opensuperagent");
  if (!candidates.includes(named)) candidates.push(named);
  return candidates;
}

function removeCgroupDir(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    /* a live process or a missing directory */
  }
}

function systemdProbeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  };
  for (const key of ["HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

function runAndClose(
  spawnImpl: SpawnLike,
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stderr: string; error?: NodeJS.ErrnoException }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnImpl(file, args, {
        env,
        stdio: ["ignore", "ignore", "pipe"],
      });
    } catch (error) {
      resolve({
        code: null,
        stderr: "",
        error: error as NodeJS.ErrnoException,
      });
      return;
    }
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, 5_000);
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 2_000) stderr += chunk.toString("utf8");
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: null, stderr, error });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

async function trySubtree(
  root: string,
  spawnImpl: SpawnLike,
): Promise<{ ok: true; controllers: string } | { ok: false; reason: string }> {
  if (!existsSync(root)) return { ok: false, reason: `${root} does not exist` };
  const dir = join(
    root,
    `osa-probe-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  try {
    mkdirSync(dir);
  } catch (error) {
    return { ok: false, reason: `${root}: ${(error as Error).message}` };
  }
  const applied = ["memory"];
  try {
    writeFileSync(join(dir, "memory.max"), "max\n");
  } catch (error) {
    removeCgroupDir(dir);
    return {
      ok: false,
      reason: `${root}: cannot write memory.max (${(error as Error).message})`,
    };
  }
  for (const [name, file] of [
    ["cpu", "cpu.max"],
    ["pids", "pids.max"],
  ] as const) {
    try {
      writeFileSync(join(dir, file), "max\n");
      applied.push(name);
    } catch {
      /* This controller is not delegated. memory.max is the required write. */
    }
  }
  const moved = await runAndClose(
    spawnImpl,
    "/bin/sh",
    ["-c", 'printf %s "$$" > "$0/cgroup.procs"', dir],
    { PATH: "/usr/bin:/bin" },
  );
  removeCgroupDir(dir);
  if (moved.error || moved.code !== 0) {
    const detail = moved.error?.message ?? moved.stderr.trim();
    return {
      ok: false,
      reason: `${root}: process could not join the child cgroup${detail ? ` (${detail})` : ""}`,
    };
  }
  return { ok: true, controllers: applied.join("+") };
}

async function trySystemd(
  spawnImpl: SpawnLike,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const result = await runAndClose(
    spawnImpl,
    "systemd-run",
    ["--user", "--scope", "--collect", "-p", "MemoryMax=32M", "--", "true"],
    systemdProbeEnv(),
  );
  if (result.error) {
    return { ok: false, reason: result.error.message };
  }
  if (result.code !== 0) {
    return {
      ok: false,
      reason: result.stderr.trim() || `systemd-run exited ${result.code}`,
    };
  }
  return { ok: true };
}

/**
 * Prefer a delegated cgroupfs subtree when `memory.max` is writable there.
 * systemd-run is the alternative from the design when that write fails and a
 * user bus can create a MemoryMax scope. The subtree keeps `--json-status-fd`
 * on a pipe and lets a task-scoped `cgroup.kill` reap every command.
 */
export async function discoverCgroup(input: {
  spawn?: SpawnLike;
  limits: CgroupLimits;
}): Promise<
  | { ok: true; placement: SubtreePlacement | SystemdPlacement }
  | { ok: false; reason: string }
> {
  const spawnImpl = input.spawn ?? nodeSpawn;
  const failures: string[] = [];
  for (const root of cgroupCandidates()) {
    const tried = await trySubtree(root, spawnImpl);
    if (tried.ok) {
      return {
        ok: true,
        placement: {
          kind: "subtree",
          root,
          limits: input.limits,
          controllers: tried.controllers,
        },
      };
    }
    failures.push(tried.reason);
  }
  const systemd = await trySystemd(spawnImpl);
  if (systemd.ok) {
    return {
      ok: true,
      placement: { kind: "systemd", limits: input.limits },
    };
  }
  failures.push(`systemd-run: ${systemd.reason}`);
  return {
    ok: false,
    reason: `cannot write memory.max in a delegated cgroup subtree (${failures.join("; ")})`,
  };
}

export function ensureTaskCgroup(
  placement: SubtreePlacement,
  taskId: string,
): string {
  const dir = join(
    placement.root,
    `opensuperagent-${sanitizeTaskId(taskId)}`,
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "memory.max"), `${placement.limits.memoryBytes}\n`);
  if (placement.controllers.split("+").includes("cpu")) {
    writeFileSync(join(dir, "cpu.max"), `${placement.limits.cpuMax}\n`);
  }
  if (placement.controllers.split("+").includes("pids")) {
    writeFileSync(join(dir, "pids.max"), `${placement.limits.pidsMax}\n`);
  }
  return dir;
}

export function killCgroup(dir: string): void {
  try {
    writeFileSync(join(dir, "cgroup.kill"), "1");
  } catch {
    /* already empty, or this cgroup does not expose cgroup.kill */
  }
}

export function systemdHelperEnv(): NodeJS.ProcessEnv {
  return systemdProbeEnv();
}
