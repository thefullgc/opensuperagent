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
import { BwrapBackend } from "../src/execution/backend/bwrap/backend.js";
import type { ShellExecResult } from "../src/execution/backend/types.js";
import { eventually } from "./helpers/harness.js";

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
      await eventually(() => {
        const procs = readFileSync(join(cgroup, "cgroup.procs"), "utf8").trim();
        return procs === "";
      });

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
      await eventually(() => {
        const procs = readFileSync(join(cgroup, "cgroup.procs"), "utf8").trim();
        return procs === "";
      });
      assert.throws(() => process.kill(scopePid, 0));
    } finally {
      if (previous === undefined) delete process.env.OSA_TEST_SECRET;
      else process.env.OSA_TEST_SECRET = previous;
      await backend.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
