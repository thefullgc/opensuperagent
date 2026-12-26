import { it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { BwrapBackend } from "../src/execution/backend/bwrap/backend.js";
import type { ShellExecResult } from "../src/execution/backend/types.js";
import type { InProcessFacadeDeps } from "../src/execution/backend/inprocess.js";
import { DataPaths } from "../src/paths.js";
import type { RunStatus, Task } from "../src/types.js";
import { eventually } from "./helpers/harness.js";

function isReaped(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}

function waitForTeardown(cgroup: string, pids: number[] = []) {
  // Linux drops zombies from cgroup.procs before their parents reap them.
  return eventually(() =>
    readFileSync(join(cgroup, "cgroup.procs"), "utf8").trim() === "" &&
    pids.every(isReaped),
  );
}

// The default npm test run does not set this. The Linux CI job does, and then
// a missing bwrap or a failed user-namespace trial fails the test.
if (process.env.OPENSUPERAGENT_BWRAP_INTEGRATION === "1") {
  it("sandboxes shell commands with bwrap", { timeout: 60_000 }, async () => {
    assert.equal(process.platform, "linux");
    const root = mkdtempSync(join(tmpdir(), "osa-bwrap-it-"));
    const workspace = join(root, "work");
    const secrets = join(root, "secrets");
    mkdirSync(workspace);
    mkdirSync(secrets);
    writeFileSync(join(workspace, "hello.txt"), "hello\n");
    writeFileSync(join(secrets, "runtime.json"), '{"token":"secret-token"}\n');
    const previous = process.env.OSA_TEST_SECRET;
    process.env.OSA_TEST_SECRET = "osa-host-secret-value";
    const backend = new BwrapBackend({
      path: process.env.OPENSUPERAGENT_BWRAP_PATH || "/usr/bin/bwrap",
      minVersion: "0.12.0",
      runner: "shell",
      cgroup: true,
      memoryMax: "512M",
      cpuQuotaPercent: 50,
      pidsMax: 128,
      network: "deny",
    });
    const run = (
      command: string,
      source: "cli" | "operation" = "cli",
      timeoutMs?: number,
      signal?: AbortSignal,
    ) => {
      const chunks: Buffer[] = [];
      return backend
        .shell()
        .exec({
          taskId: "task_bwrap",
          source,
          command,
          cwd: workspace,
          timeoutMs,
          signal,
          onData(chunk) {
            chunks.push(chunk);
          },
        })
        .then((result): ShellExecResult & { output: string } => ({
          ...result,
          output: Buffer.concat(chunks).toString("utf8"),
        }));
    };
    try {
      let report;
      try {
        report = await backend.preflight({ required: true });
      } catch (error) {
        assert.fail(
          `bwrap preflight failed; this job must fail rather than skip: ${error}`,
        );
      }
      assert.equal(report.available, true);
      assert.equal(report.details?.cgroup, "on");
      assert.equal(report.details?.cgroupMode, "subtree");

      const listed = await run("cat hello.txt");
      assert.equal(listed.exitCode, 0, listed.output);
      assert.match(listed.output, /hello/);

      const secretPath = join(secrets, "runtime.json");
      const secret = await run(`cat '${secretPath}'`);
      assert.notEqual(secret.exitCode, 0);
      assert.doesNotMatch(secret.output, /secret-token/);

      const passwd = await run("cat /etc/passwd");
      assert.notEqual(passwd.exitCode, 0);
      assert.doesNotMatch(passwd.output, /root:/);

      const env = await run("printenv");
      assert.equal(env.exitCode, 0, env.output);
      assert.doesNotMatch(env.output, /osa-host-secret-value/);
      assert.doesNotMatch(env.output, /OSA_TEST_SECRET/);
      assert.match(env.output, /PATH=\/usr\/bin:\/bin/);
      assert.match(env.output, /HOME=\/work/);

      const started = Date.now();
      const net = await run("echo >/dev/tcp/1.1.1.1/443", "cli", 8_000);
      assert.notEqual(net.exitCode, 0, net.output);
      assert.equal(net.timedOut, false);
      assert.ok(Date.now() - started < 8_000, "tcp probe hung");

      const ready = join(workspace, "ready");
      const abort = new AbortController();
      const pending = run("touch ready && sleep 30", "cli", undefined, abort.signal);
      await eventually(() => existsSync(ready));
      const cgroup = backend.taskCgroup("task_bwrap");
      assert.ok(cgroup, "task cgroup was not created");
      abort.abort();
      await assert.rejects(pending, /aborted/);
      await waitForTeardown(cgroup);

      const readyScope = join(workspace, "ready-scope");
      let scopePid = 0;
      const pendingScope = backend.shell().exec({
        taskId: "task_bwrap",
        source: "cli",
        command: "touch ready-scope && sleep 30",
        cwd: workspace,
        onData() {},
        onSpawn(pid) {
          scopePid = pid;
        },
      });
      await eventually(() => existsSync(readyScope));
      assert.ok(scopePid > 0);
      await backend.killScope("task_bwrap", "stop");
      await assert.rejects(pendingScope, /aborted/);
      await waitForTeardown(cgroup, [scopePid]);
    } finally {
      if (previous === undefined) delete process.env.OSA_TEST_SECRET;
      else process.env.OSA_TEST_SECRET = previous;
      await backend.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs an agent prompt in a session child and tears the cgroup down", { timeout: 120_000 }, async () => {
    assert.equal(process.platform, "linux");
    const root = mkdtempSync(join(tmpdir(), "osa-bwrap-session-"));
    const workspace = join(root, "work");
    const secrets = join(root, "secrets");
    mkdirSync(workspace);
    mkdirSync(secrets);
    writeFileSync(join(secrets, "runtime.json"), '{"token":"secret-token"}\n');
    const seen: string[] = [];
    const stub = createServer((req, res) => {
      seen.push(String(req.headers.authorization ?? ""));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse("done"));
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
    const address = stub.address();
    if (!address || typeof address === "string") throw new Error("stub did not bind");
    const secret = "sk-session-test-value";
    const taskId = "task_session";
    let runStatus: RunStatus = "submitted";
    const run = () => ({
      id: "run_session",
      sessionId: "sess_session",
      status: runStatus,
      inputTokens: null,
      outputTokens: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const backend = new BwrapBackend({
      path: process.env.OPENSUPERAGENT_BWRAP_PATH || "/usr/bin/bwrap",
      minVersion: "0.12.0",
      runner: "session",
      cgroup: true,
      memoryMax: "512M",
      cpuQuotaPercent: 50,
      pidsMax: 128,
      network: "deny",
      helloTimeoutMs: 45_000,
      abortGraceMs: 800,
    });
    backend.bindFacadeDeps({
      store: {
        tasks: {
          get: () => ({
            id: taskId,
            workspacePath: workspace,
            definition: {
              id: "agent",
              description: "session",
              systemPrompt: "Reply with the single word done.",
              model: "stub-model",
              tools: ["_read", "_write", "_edit", "_skill"],
              cli: { allowShell: false },
              skills: [],
            },
          }) as unknown as Task,
        },
        runs: {
          findActive: () => (runStatus === "submitted" || runStatus === "pending" ? run() : null),
          get: (id: string) => (id === "run_session" ? run() : null),
          transition: (id: string, from: RunStatus, to: RunStatus) => {
            if (id !== "run_session" || runStatus !== from) return false;
            runStatus = to;
            return true;
          },
        },
      },
      paths: new DataPaths(root),
      routerTools: {},
      agentControls: { submitResult() { return { ok: false, reason: "not used" }; } },
      events: { emit() { return { id: "evt", scope: taskId, kind: "x", summary: "", payload: null, createdAt: "" }; } },
      resolveModel: () => ({
        provider: "stub",
        protocol: "openai-compatible" as const,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: secret,
        routerModel: "stub-model",
        agentModel: "stub-model",
        maxTokens: 64,
      }),
      redact: (message: string) => message.split(secret).join("[REDACTED]"),
    } as unknown as InProcessFacadeDeps);
    try {
      let report;
      try {
        report = await backend.preflight({ required: true });
      } catch (error) {
        assert.fail(`bwrap preflight failed; this job must fail rather than skip: ${error}`);
      }
      assert.equal(report.available, true);
      const handle = await backend.facadeFactory()({
        session: {
          id: "sess_session",
          owner: taskId,
          eventsPath: join(root, "sessions", taskId, "main", "events.sqlite"),
          createdAt: new Date().toISOString(),
        },
        cwd: workspace,
        systemPrompt: "Reply with the single word done.",
        model: "stub-model",
      });
      assert.equal(handle.tagging, null);
      const spec = readFileSync(join(root, "sessions", taskId, "main", "guest-spec.json"), "utf8");
      assert.equal(spec.includes(secret), false);
      assert.equal(spec.includes("apiKey"), false);
      await handle.prompt("Say done.");
      assert.equal(runStatus, "completed");
      assert.equal(seen.includes(`Bearer ${secret}`), true);
      assert.equal(seen.some((header) => header.includes("unused")), false);
      const cgroup = backend.taskCgroup(taskId);
      assert.ok(cgroup, "session cgroup was not created");
      const procs = readFileSync(join(cgroup, "cgroup.procs"), "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map(Number);
      assert.ok(procs.length > 0, "session child was not in the cgroup");
      for (const pid of procs) {
        const env = readFileSync(`/proc/${pid}/environ`);
        assert.equal(env.includes(secret), false);
        assert.equal(env.includes("secret-token"), false);
      }
      await handle.abort("stop");
      await backend.killScope(taskId, "stop");
      await waitForTeardown(cgroup, procs);
    } finally {
      await backend.close();
      await new Promise<void>((resolve) => stub.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
}

function sse(text: string): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null) => JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: "stub-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  return [
    `data: ${chunk({ role: "assistant", content: text }, null)}`,
    "",
    `data: ${chunk({}, "stop")}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n");
}
