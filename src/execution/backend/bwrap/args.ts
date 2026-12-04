import type { ShellSource } from "../types.js";

/**
 * Environment passed to the bwrap process itself. `--clearenv` plus the
 * matching `--setenv` list is what the user command actually sees.
 * This object is not `process.env` and not Pizza's `options.env`.
 */
export const BWRAP_SPAWN_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  HOME: "/work",
  TMPDIR: "/tmp",
};

export interface BwrapArgvInput {
  bwrapPath: string;
  /** Already a realpath. The host home directory is not a mount. */
  workspace: string;
  source: ShellSource;
  command: string;
  statusFd?: number;
}

/**
 * Phase 1 argv from the design's flag table.
 * `cli` ends in `bash -c`. `operation` ends in `sh -c`.
 * The command is one argv element, not a string interpolated by a host shell.
 */
export function buildBwrapArgv(input: BwrapArgvInput): string[] {
  const shell = input.source === "cli" ? "bash" : "sh";
  const statusFd = input.statusFd ?? 3;
  return [
    input.bwrapPath,
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--proc",
    "/proc",
    "--unshare-net",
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
    "--bind",
    input.workspace,
    "/work",
    "--chdir",
    "/work",
    "--tmpfs",
    "/tmp",
    "--dev",
    "/dev",
    "--clearenv",
    "--setenv",
    "PATH",
    BWRAP_SPAWN_ENV.PATH!,
    "--setenv",
    "LANG",
    BWRAP_SPAWN_ENV.LANG!,
    "--setenv",
    "HOME",
    BWRAP_SPAWN_ENV.HOME!,
    "--setenv",
    "TMPDIR",
    BWRAP_SPAWN_ENV.TMPDIR!,
    "--json-status-fd",
    String(statusFd),
    "--",
    shell,
    "-c",
    input.command,
  ];
}
