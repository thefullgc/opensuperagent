import { readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import {
  SandboxStartError,
  type ShellExecRequest,
  type ShellExecResult,
} from "../types.js";
import type { SpawnLike } from "./cgroup.js";

export type { SpawnLike } from "./cgroup.js";

/** Forwarded stdout and stderr. Further bytes are discarded while the pipe is drained. */
export const OUTPUT_FORWARD_LIMIT = 1024 * 1024;

/**
 * Fixed host scripts. The user command is only an argument of `exec`, never
 * the `-c` script, and never a host `/bin/bash` or `/bin/sh` fallback.
 */
export const MOVE_AND_EXEC = 'printf %s "$$" > "$0/cgroup.procs" && exec "$@"';
export const EXEC_WITH_STATUS = 'exec "$@" 3>"$0"';

export function readExitCode(statusText: string): number | undefined {
  let found: number | undefined;
  for (const line of statusText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed) as { "exit-code"?: unknown };
      if (
        typeof value["exit-code"] === "number" &&
        Number.isFinite(value["exit-code"])
      ) {
        found = value["exit-code"];
      }
    } catch {
      const match = trimmed.match(/"exit-code"\s*:\s*(-?\d+)/);
      if (match) found = Number(match[1]);
    }
  }
  return found;
}

function asReadable(value: unknown): Readable | null {
  if (!value || typeof value !== "object" || !("on" in value)) return null;
  return value as Readable;
}

export interface SandboxRunInput {
  request: ShellExecRequest;
  file: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  spawnImpl: SpawnLike;
  signal?: AbortSignal;
  /** Pipe on fd 3. When false, `statusPath` is read after the process exits. */
  useStatusFd: boolean;
  statusPath?: string;
  onKill: () => void;
}

/**
 * One bwrap per command. `spawn` errors and a bwrap that exits on its own
 * without an `exit-code` record are SandboxStartError. A signal death (abort,
 * timeout, or CommandRunner.stop) is a finished command: cgroup.kill can take
 * bwrap with it, so that path does not require the status record.
 */
export function runSandboxed(input: SandboxRunInput): Promise<ShellExecResult> {
  const { request } = input;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let killedByHost = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let statusText = "";
    let stderrText = "";
    let forwarded = 0;
    let timer: NodeJS.Timeout | undefined;
    const signal = input.signal;

    const fail = (reason: string, cause?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(
        new SandboxStartError(request.taskId, reason, cause ? { cause } : undefined),
      );
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      const recorded = readExitCode(loadStatus());
      const signaled = killedByHost || exitSignal !== null;
      if (recorded === undefined && !signaled) {
        const detail = stderrText.trim().slice(0, 400);
        reject(
          new SandboxStartError(
            request.taskId,
            detail
              ? `bwrap exited ${exitCode ?? "null"} without an exit-code status record: ${detail}`
              : `bwrap exited ${exitCode ?? "null"} without an exit-code status record`,
          ),
        );
        return;
      }
      resolve({
        exitCode: recorded ?? null,
        signal: exitSignal,
        timedOut,
      });
    };
    const loadStatus = () => {
      if (!input.useStatusFd && input.statusPath) {
        try {
          return readFileSync(input.statusPath, "utf8");
        } catch {
          return statusText;
        }
      }
      return statusText;
    };
    const killChild = () => {
      if (!child) return;
      if (typeof child.pid !== "number") {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already exited */
        }
        return;
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }
    };
    const onAbort = () => {
      killedByHost = true;
      try {
        input.onKill();
      } catch {
        /* still signal the child */
      }
      killChild();
    };
    const takeOutput = (chunk: Buffer) => {
      if (forwarded >= OUTPUT_FORWARD_LIMIT) return;
      const room = OUTPUT_FORWARD_LIMIT - forwarded;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      forwarded += slice.length;
      try {
        request.onData(slice);
      } catch {
        /* keep draining so the pipe cannot fill */
      }
    };

    let child: ReturnType<SpawnLike> | undefined;
    try {
      child = input.spawnImpl(input.file, input.args, {
        env: input.env,
        detached: true,
        stdio: input.useStatusFd
          ? ["ignore", "pipe", "pipe", "pipe"]
          : ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      fail(
        code
          ? `spawn ${input.file} failed: ${code}`
          : `spawn ${input.file} failed: ${(error as Error).message}`,
        error,
      );
      return;
    }
    if (typeof child.pid === "number") request.onSpawn?.(child.pid);

    child.stdout?.on("data", (chunk: Buffer) => takeOutput(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrText.length < 8_192) stderrText += chunk.toString("utf8");
      takeOutput(chunk);
    });
    if (input.useStatusFd) {
      const status = asReadable(child.stdio?.[3]);
      if (!status) {
        killedByHost = true;
        try {
          input.onKill();
        } catch {
          /* reported as a setup failure below */
        }
        killChild();
        fail("json-status-fd was not connected");
        return;
      }
      status.on("data", (chunk: Buffer) => {
        if (statusText.length < 65_536) statusText += chunk.toString("utf8");
      });
    }
    child.once("error", (error: NodeJS.ErrnoException) => {
      const code = error.code;
      fail(
        code
          ? `spawn ${input.file} failed: ${code}`
          : `spawn ${input.file} failed: ${error.message}`,
        error,
      );
    });
    child.once("close", (code, closeSignal) => {
      exitCode = code;
      exitSignal = closeSignal;
      // Let the status fd's last chunk land before deciding exit-code is missing.
      setImmediate(succeed);
    });
    if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killedByHost = true;
        try {
          input.onKill();
        } catch {
          /* the child signal still runs */
        }
        killChild();
      }, request.timeoutMs);
    }
    if (signal?.aborted) onAbort();
    else if (signal) signal.addEventListener("abort", onAbort);
  });
}
