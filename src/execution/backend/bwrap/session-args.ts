import { existsSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GUEST_PROXY_PORT } from "../protocol.js";

/**
 * Environment of the bwrap process itself. The Node guest sees only the
 * `--setenv` list below. Neither object is `process.env`.
 */
export const SESSION_SPAWN_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  HOME: "/tmp",
  TMPDIR: "/tmp",
};

export interface RoBind {
  source: string;
  target: string;
}

export interface SessionArgvInput {
  bwrapPath: string;
  workspace: string;
  sessionDir: string;
  skillsDir: string;
  sockDir: string;
  command: string[];
  roBinds?: readonly RoBind[];
  /** Omit the status fd when this is false. Phase 1 always passes one. */
  statusFd?: number | false;
}

/**
 * Long-lived Phase 2 argv. `--disable-userns` is only on this process.
 * Phase 1 short commands do not use this builder.
 */
export function buildSessionArgv(input: SessionArgvInput): string[] {
  const argv = [
    input.bwrapPath,
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--proc",
    "/proc",
    "--unshare-net",
    // bwrap 0.12 rejects --disable-userns unless the user namespace is explicit.
    // Non-setuid bwrap would imply it, but the option parser still requires the flag.
    "--unshare-user",
    "--disable-userns",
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
    "--tmpfs",
    "/run",
    "--bind",
    input.sockDir,
    "/run/osa",
    "--bind",
    input.sessionDir,
    "/session",
    "--ro-bind",
    input.skillsDir,
    "/skills",
  ];
  const parents = new Set<string>();
  for (const bind of input.roBinds ?? []) {
    if (statSync(bind.source).isFile()) {
      const parent = dirname(bind.target);
      if (parent !== "/" && !parents.has(parent)) {
        parents.add(parent);
        argv.push("--dir", parent);
      }
    }
    argv.push("--ro-bind", bind.source, bind.target);
  }
  argv.push(
    "--clearenv",
    "--setenv",
    "PATH",
    SESSION_SPAWN_ENV.PATH!,
    "--setenv",
    "LANG",
    SESSION_SPAWN_ENV.LANG!,
    "--setenv",
    "HOME",
    SESSION_SPAWN_ENV.HOME!,
    "--setenv",
    "TMPDIR",
    SESSION_SPAWN_ENV.TMPDIR!,
    "--setenv",
    "NODE_EXTRA_CA_CERTS",
    "/run/osa/ca.pem",
    "--setenv",
    "OSA_RPC_SOCK",
    "/run/osa/rpc.sock",
    "--setenv",
    "OSA_MODEL_SOCK",
    "/run/osa/model.sock",
    "--setenv",
    "OSA_MODEL_PORT",
    String(GUEST_PROXY_PORT),
    "--setenv",
    "OSA_SPEC",
    "/session/guest-spec.json",
  );
  if (input.statusFd !== false) {
    argv.push("--json-status-fd", String(input.statusFd ?? 3));
  }
  argv.push("--", ...input.command);
  return argv;
}

export function packageRootFrom(here: string): string {
  let dir = here;
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("package root not found for the session guest");
}

/** Read-only mounts for Node, the repo, and libraries that live outside /usr. */
export function runtimeRoBinds(execPath = process.execPath): RoBind[] {
  const root = packageRootFrom(dirname(fileURLToPath(import.meta.url)));
  const binds: RoBind[] = [];
  const add = (source: string) => {
    if (!source || source === "/" || source.startsWith("/usr/") || source === "/usr") return;
    if (binds.some((bind) => bind.target === source || source.startsWith(`${bind.target}/`))) return;
    binds.push({ source, target: source });
  };
  add(root);
  let nodePath = execPath;
  try {
    nodePath = realpathSync(execPath);
  } catch {
    /* keep the path we were given */
  }
  add(nodePath);
  const listed = spawnSync("ldd", [nodePath], { encoding: "utf8" });
  if (listed.status === 0) {
    for (const line of listed.stdout.split("\n")) {
      const match = /=>\s+(\/\S+)/.exec(line) ?? /^\s*(\/lib\S+)/.exec(line);
      const lib = match?.[1];
      if (!lib || lib.startsWith("/lib/") || lib.startsWith("/lib64/") || lib.startsWith("/usr/")) {
        continue;
      }
      add(lib);
    }
  }
  return binds;
}

export function guestCommand(): string[] {
  const host = fileURLToPath(import.meta.url);
  const guest = host.replace(/session-args\.(ts|js)$/, "rpc-guest.$1");
  if (guest.endsWith(".ts")) {
    const loader = fileURLToPath(import.meta.resolve("tsx"));
    return [process.execPath, "--import", loader, guest];
  }
  return [process.execPath, guest];
}
