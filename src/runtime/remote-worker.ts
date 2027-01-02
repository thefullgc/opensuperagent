import { arch, hostname, platform } from "node:os";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { EnvironmentRecord, WorkItemRecord } from "../types.js";
import { DataPaths } from "../paths.js";
import { DockerRuntimeWorker } from "./docker-worker.js";
import { DockerSandboxProvider } from "./providers/docker-provider.js";
import type { SandboxProvider } from "./provider.js";
import { computeEnvironmentHash, EnvironmentSpecSchema } from "./spec.js";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const SAFE_INSTANCE_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,255}$/;
const MAX_FS_READ_BYTES = 2 * 1024 * 1024;
const LEASE_RENEW_INTERVAL_MS = 20_000;

const WorkerEnvVarsSchema = z
  .record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/), z.string().max(65_536))
  .default({});
const WorkerSecretFilesSchema = z
  .array(
    z.object({
      fileName: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .regex(/^[a-zA-Z0-9._-]+$/)
        .refine((v) => !v.includes("..") && !v.startsWith(".")),
      content: z.string().max(256_000),
    }),
  )
  .max(40)
  .default([]);

export interface RemoteWorkerOptions {
  serverUrl: string;
  token: string;
  name?: string;
  labels?: Record<string, string>;
  capacity?: number;
  dataDir?: string;
  /** Pluggable local SandboxProvider executed on this worker node (defaults to DockerSandboxProvider; can be MicroVM/Kata/etc.). */
  provider?: SandboxProvider;
}

class WorkerHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Standalone Pull-based Runtime Worker (`opensuperagent worker`).
 *
 * Runs on any remote Linux/macOS host, VPC bastion, or GPU/KVM machine behind NAT.
 * Outbound-only HTTP(S): registers with Control Plane, sends periodic heartbeats,
 * long-polls the Work Queue for leased runtime items, renews leases on long builds/execs,
 * delegates isolation to its pluggable local `SandboxProvider` (Docker, Kata, MicroVM, etc.),
 * and posts results back.
 */
export class RemoteWorkerNode {
  private readonly baseUrl: string;
  private readonly provider: SandboxProvider;
  private readonly paths: DataPaths;
  private readonly capacity: number;
  private readonly stableWorkerId: string;
  private readonly readOnlyTasks = new Set<string>();
  private readonly ownedInstances = new Map<string, string>();
  private readonly activeJobs = new Set<Promise<void>>();
  private workerId: string | null = null;
  private stopping = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private activeLeases = 0;

  constructor(private readonly opts: RemoteWorkerOptions) {
    this.baseUrl = opts.serverUrl.replace(/\/+$/, "");
    this.capacity = Math.max(1, Math.min(128, opts.capacity ?? 4));
    this.paths = new DataPaths(
      opts.dataDir ?? join(process.env.HOME ?? "/tmp", ".opensuperagent-worker"),
    );
    mkdirSync(this.paths.sandboxes, { recursive: true });
    mkdirSync(this.paths.workspaces, { recursive: true });
    this.stableWorkerId = loadOrCreateWorkerId(this.paths.root);
    this.provider = opts.provider ?? new DockerSandboxProvider(new DockerRuntimeWorker(this.paths));
  }

  async start(): Promise<void> {
    const check = await this.provider.checkHealth();
    if (!check.available) {
      throw new Error(
        `${this.provider.displayName} is required for osa-worker: ${check.reason ?? "unavailable"}`,
      );
    }
    const labels = {
      os: platform(),
      arch: arch(),
      provider: this.provider.kind,
      isolation: this.provider.capabilities.isolationLevel,
      ...(this.opts.labels ?? {}),
    };

    const register = async () => {
      const reg = await this.post<{ worker: { id: string; name: string } }>(
        "/api/runtime/workers/register",
        {
          id: this.stableWorkerId,
          name: this.opts.name ?? `worker-${hostname()}`,
          labels,
          capacity: this.capacity,
          metadata: {
            hostname: hostname(),
            platform: platform(),
            arch: arch(),
            provider: this.provider.kind,
            providerVersion: check.version ?? "unknown",
            isolationLevel: this.provider.capabilities.isolationLevel,
          },
        },
        15_000,
      );
      this.workerId = reg.worker.id;
      console.log(
        `[worker] registered id=${this.workerId} name=${reg.worker.name} provider=${this.provider.kind} server=${this.baseUrl} labels=${JSON.stringify(labels)}`,
      );
    };

    await register();

    this.heartbeatTimer = setInterval(() => {
      if (!this.workerId || this.stopping) return;
      void this.post(
        `/api/runtime/workers/${this.workerId}/heartbeat`,
        { activeLeases: this.activeLeases },
        10_000,
      ).catch((err) => {
        console.error(
          "[worker] heartbeat failed:",
          err instanceof Error ? err.message : String(err),
        );
      });
    }, 20_000);
    this.heartbeatTimer.unref();

    while (!this.stopping) {
      if (this.activeLeases >= this.capacity) {
        await delay(500);
        continue;
      }
      try {
        const res = await this.post<{ item: WorkItemRecord | null }>(
          `/api/runtime/workers/${this.workerId}/poll`,
          { waitMs: 15_000 },
          30_000,
        );
        if (res.item) {
          const job = this.handleWorkItem(res.item);
          this.activeJobs.add(job);
          void job.finally(() => this.activeJobs.delete(job));
        }
      } catch (err) {
        if (this.stopping) break;
        if (err instanceof WorkerHttpError && err.status === 404) {
          console.warn("[worker] registration lost (404), re-registering...");
          try {
            await register();
            continue;
          } catch (regErr) {
            console.error(
              "[worker] re-register failed:",
              regErr instanceof Error ? regErr.message : String(regErr),
            );
          }
        } else {
          console.error(
            "[worker] poll error:",
            err instanceof Error ? err.message : String(err),
          );
        }
        await delay(3_000);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.activeJobs.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.activeJobs]),
        delay(10_000),
      ]);
    }
  }

  private async handleWorkItem(item: WorkItemRecord): Promise<void> {
    this.activeLeases += 1;
    let provisionedInstanceRef: string | null = null;
    const renewTimer = setInterval(() => {
      if (!this.workerId) return;
      void this.post(
        `/api/runtime/work/${item.id}/renew`,
        { workerId: this.workerId },
        10_000,
      ).catch(() => {});
    }, LEASE_RENEW_INTERVAL_MS);
    renewTimer.unref();

    try {
      const result = await this.execute(item);
      if (
        item.kind === "provision" &&
        result &&
        typeof result === "object" &&
        typeof (result as { instanceRef?: unknown }).instanceRef === "string"
      ) {
        provisionedInstanceRef = (result as { instanceRef: string }).instanceRef;
      }
      await this.post(
        `/api/runtime/work/${item.id}/complete`,
        { workerId: this.workerId, result },
        15_000,
      );
      provisionedInstanceRef = null;
    } catch (err) {
      // If provision created an instance locally but /complete failed (e.g. 409 lease expired),
      // destroy the orphaned instance immediately so it never leaks on the worker host.
      if (provisionedInstanceRef) {
        await this.provider
          .destroy({
            sandboxId: item.sandboxId,
            instanceRef: provisionedInstanceRef,
            workerId: this.workerId,
            environmentId: item.environmentId,
            taskId: item.taskId,
          })
          .catch(() => {});
      }
      const msg = err instanceof Error ? err.message : String(err);
      await this.post(
        `/api/runtime/work/${item.id}/fail`,
        { workerId: this.workerId, error: msg },
        10_000,
      ).catch(() => {});
    } finally {
      clearInterval(renewTimer);
      this.activeLeases = Math.max(0, this.activeLeases - 1);
    }
  }

  private async execute(item: WorkItemRecord): Promise<unknown> {
    if (
      !SAFE_ID_RE.test(item.sandboxId) ||
      !SAFE_ID_RE.test(item.taskId) ||
      !SAFE_ID_RE.test(item.environmentId)
    ) {
      throw new Error("Invalid work item identifiers");
    }
    const p = item.payload;
    const requireOwnedHandle = () => {
      const ref = typeof p.instanceRef === "string" ? p.instanceRef.trim() : "";
      if (!SAFE_INSTANCE_REF_RE.test(ref) || ref.includes("..")) {
        throw new Error(`Invalid instanceRef for ${item.kind}`);
      }
      const expected = this.ownedInstances.get(item.sandboxId);
      if (expected && expected !== ref) {
        throw new Error(`instanceRef mismatch for sandbox ${item.sandboxId}`);
      }
      return {
        sandboxId: item.sandboxId,
        instanceRef: ref,
        workerId: this.workerId,
        environmentId: item.environmentId,
        taskId: item.taskId,
      };
    };
    switch (item.kind) {
      case "provision": {
        const spec = EnvironmentSpecSchema.parse(p.spec);
        const envVars = WorkerEnvVarsSchema.parse(p.envVars ?? {});
        const secretFiles = WorkerSecretFilesSchema.parse(p.secretFiles ?? []);
        const env: EnvironmentRecord = {
          id: item.environmentId,
          name: item.environmentId,
          description: "",
          spec,
          builtImage: null,
          specHash: computeEnvironmentHash(spec),
          buildStatus: "idle",
          buildLog: null,
          lastBuiltAt: null,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        };
        if (this.provider.capabilities.supportsImageBuild && this.provider.buildArtifact) {
          const built = await this.provider.buildArtifact(env);
          env.builtImage = built.image;
        }
        const workspacePath = this.paths.workspace(item.taskId);
        mkdirSync(workspacePath, { recursive: true });
        const readOnlyWorkspace = p.readOnlyWorkspace === true;
        if (readOnlyWorkspace) this.readOnlyTasks.add(item.taskId);
        else this.readOnlyTasks.delete(item.taskId);
        const provisioned = await this.provider.provision({
          sandboxId: item.sandboxId,
          taskId: item.taskId,
          environment: env,
          workspacePath,
          envVars,
          secretFiles,
          readOnlyWorkspace,
        });
        this.ownedInstances.set(item.sandboxId, provisioned.instanceRef);
        return {
          ...provisioned,
          workerId: this.workerId,
        };
      }
      case "exec": {
        const handle = requireOwnedHandle();
        return this.provider.exec({
          handle,
          command: String(p.command),
          cwd: typeof p.cwd === "string" ? p.cwd : "/work",
          timeoutMs: typeof p.timeoutMs === "number" ? p.timeoutMs : 120_000,
        });
      }
      case "pause": {
        const handle = requireOwnedHandle();
        if (!this.provider.pause) throw new Error(`Provider ${this.provider.kind} does not support pause`);
        await this.provider.pause(handle);
        return { ok: true };
      }
      case "resume": {
        const handle = requireOwnedHandle();
        if (!this.provider.resume) throw new Error(`Provider ${this.provider.kind} does not support resume`);
        await this.provider.resume(handle, {
          startupScript: typeof p.startupScript === "string" ? p.startupScript : undefined,
        });
        return { ok: true };
      }
      case "destroy": {
        const handle = requireOwnedHandle();
        this.readOnlyTasks.delete(item.taskId);
        this.ownedInstances.delete(item.sandboxId);
        await this.provider.destroy(handle);
        return { ok: true };
      }
      case "fs_read": {
        const target = safeWorkspaceTarget(this.paths.workspace(item.taskId), String(p.path), false);
        if (!existsSync(target)) throw new Error(`File not found: ${String(p.path)}`);
        const st = statSync(target);
        if (!st.isFile()) throw new Error(`Not a regular file: ${String(p.path)}`);
        if (st.size > MAX_FS_READ_BYTES) {
          throw new Error(`File exceeds max read size (${MAX_FS_READ_BYTES} bytes): ${String(p.path)}`);
        }
        const text = readFileSync(target, "utf8");
        const lines = text.split("\n");
        const rawOffset = Number(p.offset ?? 1);
        const rawLimit = Number(p.limit ?? 500);
        const offset = Number.isFinite(rawOffset) ? Math.max(1, Math.floor(rawOffset)) : 1;
        const limit = Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(2000, Math.floor(rawLimit)))
          : 500;
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const numbered = slice.map((l, i) => `${offset + i}: ${l}`).join("\n");
        return { content: numbered, totalLines: lines.length };
      }
      case "fs_write": {
        if (this.readOnlyTasks.has(item.taskId)) {
          throw new Error("Workspace is read-only; fs_write is forbidden");
        }
        const target = safeWorkspaceTarget(this.paths.workspace(item.taskId), String(p.path), true);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, String(p.content ?? ""), "utf8");
        return { ok: true, path: String(p.path) };
      }
      case "fs_edit": {
        if (this.readOnlyTasks.has(item.taskId)) {
          throw new Error("Workspace is read-only; fs_edit is forbidden");
        }
        const target = safeWorkspaceTarget(this.paths.workspace(item.taskId), String(p.path), false);
        if (!existsSync(target)) throw new Error(`File not found: ${String(p.path)}`);
        const st = statSync(target);
        if (!st.isFile() || st.size > MAX_FS_READ_BYTES) {
          throw new Error(`Cannot edit file: ${String(p.path)}`);
        }
        let content = readFileSync(target, "utf8");
        const oldText = String(p.oldText ?? "");
        const newText = String(p.newText ?? "");
        if (!oldText || !content.includes(oldText)) {
          throw new Error(`Target text not found in ${String(p.path)}`);
        }
        content = content.replace(oldText, () => newText);
        writeFileSync(target, content, "utf8");
        return { ok: true, path: String(p.path) };
      }
      default:
        throw new Error(`Unsupported work item kind: ${item.kind}`);
    }
  }

  private async post<T>(path: string, body: unknown, timeoutMs = 20_000): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.opts.token}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new WorkerHttpError(res.status, `HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }
}

function loadOrCreateWorkerId(rootDir: string): string {
  const idFile = join(rootDir, "worker-id");
  try {
    if (existsSync(idFile)) {
      const existing = readFileSync(idFile, "utf8").trim();
      if (SAFE_ID_RE.test(existing)) return existing;
    }
  } catch {
    /* create fresh id */
  }
  const fresh = `wrk_${randomBytes(8).toString("hex")}`;
  try {
    mkdirSync(rootDir, { recursive: true });
    writeFileSync(idFile, `${fresh}\n`, { mode: 0o600 });
  } catch {
    /* in-memory fallback */
  }
  return fresh;
}

/**
 * Symlink-safe workspace path containment check (guards against host filesystem escapes
 * when container code creates symlinks inside /work pointing to host paths).
 */
export function safeWorkspaceTarget(
  workspaceRoot: string,
  rawPath: string,
  allowCreate = false,
): string {
  mkdirSync(workspaceRoot, { recursive: true });
  const realRoot = realpathSync.native(workspaceRoot);
  const cleaned =
    rawPath === "/work"
      ? "."
      : rawPath.startsWith("/work/")
        ? rawPath.slice("/work/".length)
        : rawPath;
  if (isAbsolute(cleaned)) {
    throw new Error(`Path escapes remote workspace: ${rawPath}`);
  }
  const target = resolve(realRoot, cleaned);
  const rel = relative(realRoot, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes remote workspace: ${rawPath}`);
  }

  // Reject symlinks anywhere along the path (including dangling symlinks on create).
  const segments = rel === "" || rel === "." ? [] : rel.split(sep);
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    if (!existsSync(cursor)) {
      try {
        // Detect dangling symlink via lstatSync even when existsSync is false
        const lst = lstatSync(cursor);
        if (lst.isSymbolicLink()) {
          throw new Error(`Symlink not permitted in remote workspace: ${rawPath}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
      if (!allowCreate && i === segments.length - 1) return target;
      continue;
    }
    const lst = lstatSync(cursor);
    if (lst.isSymbolicLink()) {
      const resolvedLink = realpathSync.native(cursor);
      const linkRel = relative(realRoot, resolvedLink);
      if (linkRel === ".." || linkRel.startsWith(`..${sep}`) || isAbsolute(linkRel)) {
        throw new Error(`Symlink escapes remote workspace: ${rawPath}`);
      }
    }
  }
  return target;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
