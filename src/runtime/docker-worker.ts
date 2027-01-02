import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  CliProbeResult,
  CliProbeSpec,
  EnvironmentRecord,
  EnvironmentSpec,
} from "../types.js";
import type { DataPaths } from "../paths.js";
import { nowIso } from "../ids.js";
import {
  computeEnvironmentHash,
  generateDockerfile,
  imageTagForEnvironment,
  needsImageBuild,
} from "./spec.js";

export interface DockerRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type DockerRunner = (
  args: string[],
  opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    onData?: (chunk: Buffer) => void;
    cwd?: string;
  },
) => Promise<DockerRunResult>;

export interface ManagedContainerInfo {
  containerId: string;
  sandboxId: string;
  taskId: string;
  environmentId: string;
  state: string; // running | paused | exited | created | dead
  image: string;
}

export interface ProvisionDockerOptions {
  sandboxId: string;
  taskId: string;
  environment: EnvironmentRecord;
  workspacePath: string;
  envVars: Record<string, string>;
  secretFiles: { fileName: string; content: string }[];
  proxyUrlForDocker?: string;
  caCertPath?: string | null;
  persistentVolumeName?: string;
  isWarmPool?: boolean;
  /** Mount `/work` (and any parent git bare mirror) read-only for review/audit agents. */
  readOnlyWorkspace?: boolean;
}

export interface DockerExecOptions {
  containerId: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onData?: (chunk: Buffer) => void;
  logPath?: string;
}

const SAFE_CONTAINER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,255}$/;

function assertSafeContainerId(containerId: string): string {
  const clean = containerId.trim();
  if (!SAFE_CONTAINER_ID_RE.test(clean) || clean.includes("..")) {
    throw new Error(`Invalid container reference: ${containerId}`);
  }
  return clean;
}

const SAFE_RUNTIME_CLASS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const INTERNAL_NETWORK = "osa-internal";

export function defaultDockerRunner(dockerBin = "docker"): DockerRunner {
  return (args, opts) =>
    new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(dockerBin, args, {
          cwd: opts?.cwd,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolve({
          code: 1,
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const maxBuf = 256_000;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", onAbort);
        resolve({ code, stdout, stderr, timedOut });
      };
      const kill = () => {
        try {
          if (process.platform !== "win32" && child.pid) {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already exited */
          }
        }
        // Destroy stdio handles so an orphaned grandchild holding open FDs
        // (e.g., macOS Docker Desktop com.docker.cli) cannot block settlement.
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      };
      const onAbort = () => kill();
      let timer: NodeJS.Timeout | undefined;
      if (opts?.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          kill();
        }, opts.timeoutMs);
        timer.unref();
      }
      if (opts?.signal?.aborted) kill();
      else opts?.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        opts?.onData?.(chunk);
        if (stdout.length < maxBuf) stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        opts?.onData?.(chunk);
        if (stderr.length < maxBuf) stderr += chunk.toString("utf8");
      });
      child.once("error", (err) => {
        stderr += err.message;
        finish(1);
      });
      child.once("close", (code) => finish(code));
    });
}

/**
 * Local Docker / OCI Runtime Worker.
 *
 * Manages detached, cgroup-limited containers whose lifecycle survives
 * OpenSuperAgent Control Plane restarts. Handles:
 * - Declarative image builds with content-hash caching (`osa-env/<id>:<hash>`)
 * - Detached container provisioning with `/work` mount, `/run/secrets` (0400),
 *   network isolation, and `startupScript` execution
 * - Verified CLI capability probing (`cliProbes`)
 * - Pause / Resume (idle suspension)
 * - Startup Reconcile (re-discovering surviving containers by label)
 */
export class DockerRuntimeWorker {
  private readonly run: DockerRunner;
  private readonly instanceId: string;
  private internalNetReady = false;

  constructor(
    private readonly paths: DataPaths,
    runner?: DockerRunner,
  ) {
    this.run = runner ?? defaultDockerRunner();
    this.instanceId = createHash("sha256")
      .update(resolve(this.paths.root))
      .digest("hex")
      .slice(0, 12);
  }

  async checkAvailability(): Promise<{
    available: boolean;
    version?: string;
    reason?: string;
  }> {
    const res = await this.run(
      ["info", "--format", "{{.ServerVersion}}"],
      { timeoutMs: 8_000 },
    );
    if (res.code !== 0) {
      return {
        available: false,
        reason: (res.stderr || res.stdout || "docker daemon unavailable").trim().slice(0, 300),
      };
    }
    return {
      available: true,
      version: res.stdout.trim() || "unknown",
    };
  }

  async imageExists(tag: string): Promise<boolean> {
    const res = await this.run(["image", "inspect", tag], { timeoutMs: 10_000 });
    return res.code === 0;
  }

  /**
   * Build and cache the OCI image for an EnvironmentSpec.
   * If no packages or setupScript are specified, returns `spec.baseImage` directly.
   */
  async buildEnvironment(
    env: EnvironmentRecord,
    opts?: { force?: boolean; onLog?: (chunk: string) => void },
  ): Promise<{ image: string; specHash: string; log: string; cached: boolean }> {
    const specHash = computeEnvironmentHash(env.spec);
    if (!needsImageBuild(env.spec)) {
      return {
        image: env.spec.baseImage,
        specHash,
        log: `Using base image directly: ${env.spec.baseImage}`,
        cached: true,
      };
    }
    const tag = imageTagForEnvironment(env.id, specHash);
    if (!opts?.force && (await this.imageExists(tag))) {
      return {
        image: tag,
        specHash,
        log: `Reusing cached environment image ${tag}`,
        cached: true,
      };
    }
    const buildDir = join(this.paths.environmentBuilds, `${env.id}-${specHash}`);
    mkdirSync(buildDir, { recursive: true });
    const dockerfile = generateDockerfile(env.spec);
    writeFileSync(join(buildDir, "Dockerfile"), dockerfile, "utf8");

    let log = "";
    const res = await this.run(
      ["build", "-t", tag, buildDir],
      {
        timeoutMs: 15 * 60 * 1000,
        onData: (chunk) => {
          const text = chunk.toString("utf8");
          log = (log + text).slice(-64_000);
          opts?.onLog?.(text);
        },
      },
    );
    if (res.code !== 0) {
      throw new Error(
        `Docker build failed for ${env.id} (exit ${res.code}): ${(res.stderr || log).slice(-1500)}`,
      );
    }
    return { image: tag, specHash, log: log || res.stdout, cached: false };
  }

  private async ensureInternalNetwork(): Promise<boolean> {
    if (this.internalNetReady) return true;
    const inspect = await this.run(["network", "inspect", INTERNAL_NETWORK], {
      timeoutMs: 5_000,
    });
    if (inspect.code === 0) {
      this.internalNetReady = true;
      return true;
    }
    const create = await this.run(
      ["network", "create", "--internal", INTERNAL_NETWORK],
      { timeoutMs: 10_000 },
    );
    this.internalNetReady = create.code === 0;
    return this.internalNetReady;
  }

  /** Write/replace read-only secret files in a sandbox's host-mounted /run/secrets dir. */
  writeSecretFiles(
    sandboxId: string,
    secretFiles: { fileName: string; content: string }[],
  ): string {
    const sbxDir = this.paths.sandboxDir(sandboxId);
    const secretsDir = join(sbxDir, "secrets");
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    chmodSync(secretsDir, 0o700);
    const resolvedDir = resolve(secretsDir);
    for (const file of secretFiles) {
      if (
        !file.fileName ||
        file.fileName === "." ||
        file.fileName === ".." ||
        file.fileName.includes("..") ||
        file.fileName.includes("/") ||
        file.fileName.includes("\\") ||
        !/^[a-zA-Z0-9._-]{1,120}$/.test(file.fileName)
      ) {
        throw new Error(`Invalid secret file name: ${file.fileName}`);
      }
      const target = resolve(resolvedDir, file.fileName);
      if (dirname(target) !== resolvedDir) {
        throw new Error(`Secret file escapes secrets directory: ${file.fileName}`);
      }
      if (existsSync(target)) {
        rmSync(target, { force: true });
      }
      writeFileSync(target, file.content, { mode: 0o400 });
      chmodSync(target, 0o400);
    }
    return secretsDir;
  }

  async provision(opts: ProvisionDockerOptions): Promise<{
    containerId: string;
    image: string;
    capabilities: CliProbeResult[];
  }> {
    const spec = opts.environment.spec;
    const image = opts.environment.builtImage || spec.baseImage;
    const secretsDir = this.writeSecretFiles(opts.sandboxId, opts.secretFiles);

    const args: string[] = [
      "run",
      "-d",
      "--init",
      "--name",
      `osa-${opts.sandboxId}`,
      "--label",
      "osa.managed=true",
      "--label",
      `osa.instance=${this.instanceId}`,
      "--label",
      `osa.sandbox_id=${opts.sandboxId}`,
      "--label",
      `osa.task_id=${opts.taskId}`,
      "--label",
      `osa.env_id=${opts.environment.id}`,
      ...(opts.isWarmPool ? ["--label", "osa.pool=true"] : []),
      "--workdir",
      "/work",
      "--cap-drop=ALL",
      "--security-opt",
      "no-new-privileges",
    ];

    // Optional OCI runtime class (e.g. gVisor "runsc" or Kata Containers MicroVM "kata") — fail closed!
    const runtimeClass = spec.providerConfig?.runtimeClass;
    if (runtimeClass !== undefined) {
      if (
        typeof runtimeClass !== "string" ||
        !SAFE_RUNTIME_CLASS_RE.test(runtimeClass) ||
        runtimeClass.includes("..")
      ) {
        throw new Error(
          `Invalid Docker providerConfig.runtimeClass: ${String(runtimeClass)}`,
        );
      }
      args.push("--runtime", runtimeClass);
    }

    // Resource limits (cgroup isolation)
    const r = spec.resources;
    if (r.cpu) args.push("--cpus", String(r.cpu));
    if (r.memoryMb) args.push("--memory", `${r.memoryMb}m`);
    if (r.pidsMax) args.push("--pids-limit", String(r.pidsMax));

    // Network policy
    if (spec.network.policy === "none") {
      args.push("--network", "none");
    } else if (spec.network.policy === "egress-allowlist") {
      // Attach to host gateway so EgressProxy is reachable; on Linux internal network
      // prevents direct routing while proxy carries allowlisted traffic.
      args.push("--add-host", "host.docker.internal:host-gateway");
      if (process.platform === "linux" && (await this.ensureInternalNetwork())) {
        args.push("--network", INTERNAL_NETWORK);
      }
    } else {
      args.push("--add-host", "host.docker.internal:host-gateway");
    }

    // Mounts: workspace + git worktree parent mirror (strictly confined to paths.repos) + read-only secrets + egress CA
    const wsMount = opts.readOnlyWorkspace
      ? `${opts.workspacePath}:/work:ro`
      : `${opts.workspacePath}:/work`;
    args.push("-v", wsMount);
    const gitMirror = detectWorktreeGitMirror(opts.workspacePath, this.paths.repos);
    if (gitMirror) {
      args.push(
        "-v",
        opts.readOnlyWorkspace ? `${gitMirror}:${gitMirror}:ro` : `${gitMirror}:${gitMirror}`,
      );
    }
    args.push("-v", `${secretsDir}:/run/secrets:ro`);
    if (opts.caCertPath && existsSync(opts.caCertPath)) {
      args.push("-v", `${opts.caCertPath}:/run/osa/egress-ca.pem:ro`);
    }
    if (opts.persistentVolumeName) {
      args.push("-v", `${opts.persistentVolumeName}:/home/agent`);
    }

    // Environment variables (4-layer merged + git safe.directory + proxy settings + CA trust + placeholders)
    const mergedEnv: Record<string, string> = {
      HOME: "/home/agent",
      LANG: "C.UTF-8",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
      ...opts.envVars,
    };
    if (opts.proxyUrlForDocker && spec.network.policy !== "none") {
      mergedEnv.HTTP_PROXY = opts.proxyUrlForDocker;
      mergedEnv.HTTPS_PROXY = opts.proxyUrlForDocker;
      mergedEnv.http_proxy = opts.proxyUrlForDocker;
      mergedEnv.https_proxy = opts.proxyUrlForDocker;
      mergedEnv.NO_PROXY = "localhost,127.0.0.1";
      mergedEnv.no_proxy = "localhost,127.0.0.1";
    }
    if (opts.caCertPath && existsSync(opts.caCertPath)) {
      mergedEnv.NODE_EXTRA_CA_CERTS = "/run/osa/egress-ca.pem";
      mergedEnv.SSL_CERT_FILE = "/tmp/osa-ca-bundle.pem";
      mergedEnv.CURL_CA_BUNDLE = "/tmp/osa-ca-bundle.pem";
      mergedEnv.REQUESTS_CA_BUNDLE = "/tmp/osa-ca-bundle.pem";
      mergedEnv.GIT_SSL_CAINFO = "/tmp/osa-ca-bundle.pem";
    }
    for (const [k, v] of Object.entries(mergedEnv)) {
      args.push("-e", `${k}=${v}`);
    }

    // Long-lived idle entrypoint: builds combined system+egress CA bundle once on boot,
    // and survives Control Plane restarts cleanly.
    const bootCmd = [
      "mkdir -p /home/agent /work",
      "if [ -f /run/osa/egress-ca.pem ]; then " +
        "cat /etc/ssl/certs/ca-certificates.crt /etc/ssl/cert.pem /run/osa/egress-ca.pem 2>/dev/null > /tmp/osa-ca-bundle.pem || cp /run/osa/egress-ca.pem /tmp/osa-ca-bundle.pem; " +
        "fi",
      "trap 'exit 0' TERM INT",
      "while :; do sleep 3600 & wait $!; done",
    ].join("; ");
    args.push(image, "sh", "-c", bootCmd);

    const res = await this.run(args, { timeoutMs: 120_000 });
    if (res.code !== 0) {
      this.cleanupSandboxDir(opts.sandboxId);
      throw new Error(
        `Failed to start sandbox container (${image}): ${(res.stderr || res.stdout).trim().slice(0, 600)}`,
      );
    }
    const containerId = res.stdout.trim().split("\n")[0]!.trim();

    // Execute startupScript on every fresh boot
    if (spec.startupScript?.trim()) {
      const startup = await this.exec({
        containerId,
        command: spec.startupScript,
        timeoutMs: 120_000,
      });
      if (startup.exitCode !== 0) {
        await this.destroy(containerId, opts.sandboxId);
        throw new Error(
          `Environment startupScript failed (exit ${startup.exitCode}): ${startup.output.slice(0, 500)}`,
        );
      }
    }

    const capabilities = await this.probeClis(containerId, spec.cliProbes ?? []);
    return { containerId, image, capabilities };
  }

  async exec(opts: DockerExecOptions): Promise<{
    exitCode: number | null;
    output: string;
    timedOut: boolean;
  }> {
    const cid = assertSafeContainerId(opts.containerId);
    const cwd = opts.cwd || "/work";
    let output = "";
    const res = await this.run(
      ["exec", "-w", cwd, "--", cid, "sh", "-c", opts.command],
      {
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        onData: (chunk) => {
          opts.onData?.(chunk);
          if (opts.logPath) {
            try {
              appendFileSync(opts.logPath, chunk);
            } catch {
              /* best effort log write */
            }
          }
          if (output.length < 128_000) output += chunk.toString("utf8");
        },
      },
    );
    return {
      exitCode: res.code,
      output: output || `${res.stdout}${res.stderr}`,
      timedOut: res.timedOut === true,
    };
  }

  async probeClis(
    containerId: string,
    probes: readonly CliProbeSpec[],
  ): Promise<CliProbeResult[]> {
    const results: CliProbeResult[] = [];
    for (const probe of probes) {
      const res = await this.exec({
        containerId,
        command: probe.command,
        timeoutMs: 10_000,
      });
      results.push({
        name: probe.name,
        available: res.exitCode === 0,
        output: res.output.trim().split("\n")[0]?.slice(0, 200) ?? "",
        description: probe.description,
        checkedAt: nowIso(),
      });
    }
    return results;
  }

  async pause(containerId: string): Promise<void> {
    const cid = assertSafeContainerId(containerId);
    // On macOS Docker Desktop (linuxkit + cgroups v2), `docker pause` can wedge
    // containerd's freezer so later inspect/unpause calls hang. `docker stop -t 2`
    // frees CPU/RAM cleanly while preserving the container's writable layer and
    // persistent /home/agent volume, and `resume()` restarts it via `docker start`.
    if (process.platform === "darwin") {
      const res = await this.run(["stop", "-t", "2", cid], { timeoutMs: 15_000 });
      if (res.code !== 0 && !/not running|already stopped/i.test(res.stderr)) {
        throw new Error(`Failed to pause (stop) container ${cid}: ${res.stderr.trim()}`);
      }
      return;
    }
    const res = await this.run(["pause", cid], { timeoutMs: 15_000 });
    if (res.code !== 0 && !/already paused/i.test(res.stderr)) {
      throw new Error(`Failed to pause container ${cid}: ${res.stderr.trim()}`);
    }
  }

  async resume(containerId: string, startupScript?: string): Promise<void> {
    const cid = assertSafeContainerId(containerId);
    const state = await this.inspectState(cid);
    if (state === "paused") {
      const res = await this.run(["unpause", cid], { timeoutMs: 15_000 });
      if (res.code !== 0) {
        throw new Error(`Failed to unpause container ${cid}: ${res.stderr.trim()}`);
      }
    } else if (state === "exited" || state === "created") {
      const res = await this.run(["start", cid], { timeoutMs: 20_000 });
      if (res.code !== 0) {
        throw new Error(`Failed to start container ${cid}: ${res.stderr.trim()}`);
      }
    } else if (state !== "running") {
      throw new Error(`Container ${cid} is not resumable (state=${state ?? "missing"})`);
    }
    if (startupScript?.trim()) {
      await this.exec({
        containerId: cid,
        command: startupScript,
        timeoutMs: 60_000,
      });
    }
  }

  async destroy(containerId: string, sandboxId?: string): Promise<void> {
    if (containerId) {
      const cid = assertSafeContainerId(containerId);
      // Thaw cgroup freezer before rm -f: paused containers can stall docker rm -f on containerd.
      await this.run(["unpause", cid], { timeoutMs: 5_000 }).catch(() => {});
      await this.run(["rm", "-f", cid], { timeoutMs: 20_000 });
    }
    if (sandboxId) this.cleanupSandboxDir(sandboxId);
  }

  async inspectState(containerId: string): Promise<string | null> {
    const cid = assertSafeContainerId(containerId);
    const res = await this.run(
      ["inspect", "--format", "{{.State.Status}}", cid],
      { timeoutMs: 8_000 },
    );
    if (res.code !== 0) return null;
    return res.stdout.trim() || null;
  }

  async listManagedContainers(): Promise<ManagedContainerInfo[]> {
    const res = await this.run(
      [
        "ps",
        "-a",
        "--filter",
        "label=osa.managed=true",
        "--filter",
        `label=osa.instance=${this.instanceId}`,
        "--format",
        '{{.ID}}\t{{.Label "osa.sandbox_id"}}\t{{.Label "osa.task_id"}}\t{{.Label "osa.env_id"}}\t{{.State}}\t{{.Image}}',
      ],
      { timeoutMs: 10_000 },
    );
    if (res.code !== 0) return [];
    return res.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [containerId, sandboxId, taskId, environmentId, state, image] = line.split("\t");
        return {
          containerId: containerId ?? "",
          sandboxId: sandboxId ?? "",
          taskId: taskId ?? "",
          environmentId: environmentId ?? "",
          state: state ?? "unknown",
          image: image ?? "",
        };
      })
      .filter((c) => Boolean(c.containerId && c.sandboxId));
  }

  /** Inspect container filesystem diff / installed CLI binaries to help promote deltas back into Environment. */
  async inspectPackageDelta(containerId: string): Promise<{
    diffSummary: string[];
    installedBins: string[];
  }> {
    const cid = assertSafeContainerId(containerId);
    const diffRes = await this.run(["diff", cid], { timeoutMs: 10_000 });
    const diffLines =
      diffRes.code === 0
        ? diffRes.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, 100)
        : [];
    const binsRes = await this.exec({
      containerId,
      command:
        "ls -1 /usr/local/bin /home/agent/.local/bin 2>/dev/null | head -n 60 || true",
      timeoutMs: 8_000,
    });
    const installedBins = binsRes.output
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    return { diffSummary: diffLines, installedBins };
  }

  private cleanupSandboxDir(sandboxId: string): void {
    const dir = this.paths.sandboxDir(sandboxId);
    if (existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
}

export function detectWorktreeGitMirror(
  workspacePath: string,
  allowedReposRoot?: string,
): string | null {
  try {
    const dotGit = join(workspacePath, ".git");
    if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return null;
    const raw = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(raw);
    if (!match?.[1]) return null;
    const rawTarget = match[1].trim();
    const gitDir = isAbsolute(rawTarget)
      ? rawTarget
      : resolve(workspacePath, rawTarget);
    // Standard git worktree layout: <bareRepo>/worktrees/<name>
    const bareCandidate = resolve(gitDir, "../..");
    const chosen = existsSync(join(bareCandidate, "HEAD"))
      ? bareCandidate
      : existsSync(gitDir)
        ? gitDir
        : null;
    if (!chosen || !statSync(chosen).isDirectory()) return null;
    const realChosen = realpathSync(chosen);
    if (allowedReposRoot) {
      if (!existsSync(allowedReposRoot)) return null;
      const realRoot = realpathSync(allowedReposRoot);
      const rel = relative(realRoot, realChosen);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        return null;
      }
    }
    return chosen;
  } catch {
    return null;
  }
}

export function buildSpecForTest(partial: Partial<EnvironmentSpec> & { baseImage: string }): EnvironmentSpec {
  return {
    kind: partial.kind ?? "docker",
    baseImage: partial.baseImage,
    packages: partial.packages,
    setupScript: partial.setupScript,
    startupScript: partial.startupScript,
    env: partial.env,
    cliProbes: partial.cliProbes,
    network: partial.network ?? { policy: "egress-allowlist", allowDomains: [] },
    resources: partial.resources ?? { cpu: 2, memoryMb: 1024, pidsMax: 256, diskGb: 10 },
    lifecycle: partial.lifecycle ?? { mode: "ephemeral", idlePauseSec: 300, warmPoolSize: 0 },
    workerSelector: partial.workerSelector,
  };
}
