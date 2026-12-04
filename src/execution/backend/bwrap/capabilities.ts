import {
  spawn as nodeSpawn,
  type ChildProcess,
} from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { BackendReport } from "../types.js";
import {
  discoverCgroup,
  limitsFrom,
  type CgroupPlacement,
  type SpawnLike,
} from "./cgroup.js";

/** CVE-2026-87766. Configurable min_version may raise this floor, not lower it. */
export const BWRAP_FLOOR = "0.12.0";

export const APPARMOR_SYSCTL_WARNING =
  "Do not set kernel.apparmor_restrict_unprivileged_userns=0.";

export interface PathStat {
  isFile: boolean;
  mode: number;
  executable: boolean;
}

export interface BwrapRuntime {
  platform: NodeJS.Platform;
  spawn: SpawnLike;
  stat: (path: string) => PathStat | null;
}

export interface BwrapInspectOptions {
  path: string;
  minVersion: string;
  runner: "shell" | "session";
  cgroup: boolean;
  memoryMax: string;
  cpuQuotaPercent: number;
  pidsMax: number;
}

export function defaultBwrapRuntime(): BwrapRuntime {
  return {
    platform: process.platform,
    spawn: nodeSpawn,
    stat: statExecutable,
  };
}

export function statExecutable(path: string): PathStat | null {
  try {
    const info = statSync(path);
    let executable = false;
    try {
      accessSync(path, constants.X_OK);
      executable = true;
    } catch {
      executable = false;
    }
    return { isFile: info.isFile(), mode: info.mode, executable };
  } catch {
    return null;
  }
}

/** First `x.y.z` in the text. Comparison is numeric per component, not lexical. */
export function parseVersion(text: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Negative when `left` is older. Null when either side has no `x.y.z`. */
export function compareVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  }
  return 0;
}

export function apparmorProfile(bwrapPath: string): string {
  return `abi <abi/4.0>,
include <tunables/global>

profile bwrap ${bwrapPath} flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
`;
}

function apparmorGuidance(bwrapPath: string, stderr: string): string {
  const detail = stderr.trim().slice(0, 500);
  return [
    "User namespace trial failed.",
    detail,
    APPARMOR_SYSCTL_WARNING,
    "Install this profile and load it with `apparmor_parser -r /etc/apparmor.d/bwrap`:",
    apparmorProfile(bwrapPath).trimEnd(),
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

function readRestrictUserns(): string | null {
  try {
    return readFileSync(
      "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
      "utf8",
    ).trim();
  } catch {
    return null;
  }
}

function isMountFailure(stderr: string): boolean {
  return /No such file|Can't find source|not a mountpoint|Invalid argument/i.test(
    stderr,
  );
}

function isNamespaceDenial(stderr: string): boolean {
  return /apparmor|user namespace|userns|No permissions to create new namespace|setting up uid map|CLONE_NEWUSER|Operation not permitted/i.test(
    stderr,
  );
}

interface Captured {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

function runCaptured(
  spawnImpl: SpawnLike,
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<Captured> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnImpl(file, args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        error: error as NodeJS.ErrnoException,
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    const take = (current: string, chunk: Buffer) =>
      current.length >= 16_384
        ? current
        : (current + chunk.toString("utf8")).slice(0, 16_384);
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = take(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = take(stderr, chunk);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, error });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function unavailable(
  details: Record<string, string>,
  reason: string,
): { report: BackendReport; placement: null } {
  return {
    report: {
      id: "bwrap",
      available: false,
      reasons: [reason],
      details,
    },
    placement: null,
  };
}

/**
 * Preflight order from the design: Linux, absolute non-setuid executable,
 * version >= 0.12.0, a real user-namespace trial, AppArmor guidance, then
 * cgroup writes when requested. `runner: session` still takes every binary
 * check and then fails closed.
 */
export async function inspectBwrap(input: {
  options: BwrapInspectOptions;
  runtime: BwrapRuntime;
}): Promise<{ report: BackendReport; placement: CgroupPlacement | null }> {
  const { options, runtime } = input;
  const details: Record<string, string> = {
    version: "n/a",
    cgroup: "off",
    path: options.path,
    runner: options.runner,
    platform: runtime.platform,
    network: "deny",
  };

  if (runtime.platform !== "linux") {
    return unavailable(
      details,
      `bwrap requires Linux; this host is ${runtime.platform}. It is not available here and will not fall back to inprocess or seatbelt`,
    );
  }
  if (!isAbsolute(options.path)) {
    return unavailable(
      details,
      `bwrap path ${options.path} is an unqualified name; set execution.bwrap.path to an absolute executable such as /usr/bin/bwrap`,
    );
  }
  const stat = runtime.stat(options.path);
  if (!stat || !stat.isFile) {
    return unavailable(
      details,
      `bwrap path ${options.path} is not an executable file`,
    );
  }
  if ((stat.mode & 0o4000) !== 0) {
    return unavailable(
      details,
      `bwrap at ${options.path} is setuid; bubblewrap 0.12.0 dropped setuid builds (CVE-2026-87766)`,
    );
  }
  if (!stat.executable) {
    return unavailable(
      details,
      `bwrap path ${options.path} is not executable`,
    );
  }

  const floor = compareVersions(options.minVersion, BWRAP_FLOOR);
  if (floor === null) {
    return unavailable(
      details,
      `execution.bwrap.min_version ${options.minVersion} is not an x.y.z version`,
    );
  }
  if (floor < 0) {
    return unavailable(
      details,
      `execution.bwrap.min_version ${options.minVersion} is below the required floor ${BWRAP_FLOOR} (CVE-2026-87766). Ubuntu 24.04's bubblewrap 0.9.0 is not sufficient`,
    );
  }

  const versionRun = await runCaptured(
    runtime.spawn,
    options.path,
    ["--version"],
    { PATH: "/usr/bin:/bin", LANG: "C" },
  );
  if (versionRun.error) {
    const code = versionRun.error.code ? `${versionRun.error.code}: ` : "";
    return unavailable(
      details,
      `cannot execute ${options.path}: ${code}${versionRun.error.message}`,
    );
  }
  const versionText = `${versionRun.stdout}\n${versionRun.stderr}`;
  const parsed = parseVersion(versionRun.stdout) ?? parseVersion(versionRun.stderr);
  if (!parsed) {
    return unavailable(
      details,
      `bwrap --version output has no x.y.z version: ${versionText.trim().slice(0, 200) || "(empty)"}`,
    );
  }
  const version = parsed.join(".");
  details.version = version;
  const newer = compareVersions(version, options.minVersion);
  if (newer === null || newer < 0) {
    return unavailable(
      details,
      `bwrap version ${version} is older than ${options.minVersion} (need >= ${BWRAP_FLOOR} for CVE-2026-87766). Ubuntu 24.04's bubblewrap 0.9.0 is not sufficient`,
    );
  }

  const trial = await runCaptured(
    runtime.spawn,
    options.path,
    [
      "--die-with-parent",
      "--ro-bind",
      "/usr",
      "/usr",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib64",
      "/lib64",
      "--tmpfs",
      "/tmp",
      "true",
    ],
    { PATH: "/usr/bin:/bin" },
  );
  if (trial.error || trial.code !== 0) {
    const stderr = `${trial.stderr}\n${trial.stdout}`.trim();
    const restricted = readRestrictUserns() === "1";
    const reason =
      !isMountFailure(stderr) && (isNamespaceDenial(stderr) || restricted)
        ? apparmorGuidance(options.path, stderr)
        : `user namespace trial failed (${trial.error?.message ?? `exit ${trial.code}`}): ${stderr.slice(0, 500) || "no output"}`;
    return unavailable(details, reason);
  }
  details.userns = "ok";

  let placement: CgroupPlacement = { kind: "off" };
  if (options.cgroup) {
    let limits;
    try {
      limits = limitsFrom(options);
    } catch (error) {
      return unavailable(details, (error as Error).message);
    }
    const found = await discoverCgroup({ spawn: runtime.spawn, limits });
    if (!found.ok) return unavailable(details, found.reason);
    placement = found.placement;
    details.cgroup = "on";
    details.cgroupMode = found.placement.kind;
    if (found.placement.kind === "subtree") {
      details.limits = found.placement.controllers;
    }
  }

  if (options.runner !== "shell") {
    return unavailable(
      details,
      `runner ${options.runner} is not implemented; this build only runs runner shell and will not fall back to inprocess`,
    );
  }

  return {
    report: {
      id: "bwrap",
      available: true,
      reasons: [],
      details,
    },
    placement,
  };
}
