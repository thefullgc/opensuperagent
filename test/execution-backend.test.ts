import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { App } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  BackendSelectionError,
  InProcessBackend,
  SandboxStartError,
  createBackendRegistry,
  selectExecutionBackend,
} from "../src/execution/backend/index.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const nodeArgs = ["--import", import.meta.resolve("tsx"), cli];
const shellProbe =
  "printf '%s|%s|%s' \"${OSA_PROBE-<unset>}\" \"${NODE_OSA_PROBE-<unset>}\" \"${PATH+set}\"";

async function withBackendEnv<T>(
  value: string | undefined,
  fn: () => Promise<T> | T,
): Promise<T> {
  const previous = process.env.OPENSUPERAGENT_EXECUTION_BACKEND;
  if (value === undefined) delete process.env.OPENSUPERAGENT_EXECUTION_BACKEND;
  else process.env.OPENSUPERAGENT_EXECUTION_BACKEND = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.OPENSUPERAGENT_EXECUTION_BACKEND;
    else process.env.OPENSUPERAGENT_EXECUTION_BACKEND = previous;
  }
}

async function captureLogs<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    return { value: await fn(), lines };
  } finally {
    console.log = original;
  }
}

function backendLine(lines: string[]): Record<string, unknown> {
  const reports = lines.filter((line) => line.startsWith("[backend] "));
  assert.equal(reports.length, 1, lines.join("\n"));
  return JSON.parse(reports[0]!.slice("[backend] ".length)) as Record<string, unknown>;
}

function selectionError(id: string) {
  return (err: unknown) => {
    assert.ok(err instanceof BackendSelectionError);
    assert.equal(err instanceof SandboxStartError, false);
    assert.equal(err.code, "BACKEND_SELECTION");
    assert.notEqual(err.code, "SANDBOX_START");
    assert.deepEqual(err.report, {
      id,
      available: false,
      reasons: [`Execution backend ${id} is not registered`],
    });
    assert.match(err.message, new RegExp(id));
    return true;
  };
}

it("omits the backend and treats an empty env var as inprocess", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-backend-config-"));
  const file = join(dir, "config.json");
  try {
    await withBackendEnv(undefined, async () => {
      assert.equal(
        loadConfig(resolve("config.example.yaml")).execution.backend,
        undefined,
      );
      writeFileSync(file, JSON.stringify({ execution: { backend: "inprocess" } }));
      const explicit = loadConfig(file);
      assert.equal(explicit.execution.backend, "inprocess");
      const selected = await captureLogs(() =>
        selectExecutionBackend(createBackendRegistry(), explicit),
      );
      assert.equal(selected.value.id, "inprocess");
      const report = backendLine(selected.lines);
      assert.equal(report.id, "inprocess");
      assert.equal(report.available, true);
      assert.equal(report.version, "n/a");
      assert.equal(report.cgroup, "off");
      assert.deepEqual(report.reasons, []);

      writeFileSync(file, JSON.stringify({}));
      const omitted = loadConfig(file);
      assert.equal(omitted.execution.backend, undefined);
      const fallback = await captureLogs(() =>
        selectExecutionBackend(createBackendRegistry(), omitted),
      );
      assert.equal(fallback.value.id, "inprocess");
      assert.equal(backendLine(fallback.lines).cgroup, "off");
    });

    await withBackendEnv("", async () => {
      writeFileSync(file, JSON.stringify({ execution: { backend: "inprocess" } }));
      const loaded = loadConfig(file);
      assert.equal(loaded.execution.backend, "inprocess");
      const selected = await captureLogs(() =>
        selectExecutionBackend(createBackendRegistry(), loaded),
      );
      assert.equal(selected.value.id, "inprocess");

      writeFileSync(file, JSON.stringify({}));
      const omitted = loadConfig(file);
      assert.equal(omitted.execution.backend, undefined);
      const fallback = await captureLogs(() =>
        selectExecutionBackend(createBackendRegistry(), omitted),
      );
      assert.equal(fallback.value.id, "inprocess");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("lets the env var override the file and rejects auto and unknown ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-backend-select-"));
  const file = join(dir, "config.json");
  try {
    writeFileSync(file, JSON.stringify({ execution: { backend: "docker" } }));
    await withBackendEnv("inprocess", async () => {
      const loaded = loadConfig(file);
      assert.equal(loaded.execution.backend, "inprocess");
      const selected = await captureLogs(() =>
        selectExecutionBackend(createBackendRegistry(), loaded),
      );
      assert.equal(selected.value.id, "inprocess");
    });

    writeFileSync(file, JSON.stringify({ execution: { backend: "inprocess" } }));
    const fileInprocess = loadConfig(file);
    for (const id of ["auto", "bwrap", "docker", "seatbelt"]) {
      await withBackendEnv(id, async () => {
        assert.equal(loadConfig(file).execution.backend, id);
        await assert.rejects(
          () => selectExecutionBackend(createBackendRegistry(), fileInprocess),
          selectionError(id),
        );
      });
    }

    writeFileSync(file, JSON.stringify({ execution: { backend: "auto" } }));
    await withBackendEnv(undefined, async () => {
      const loaded = loadConfig(file);
      assert.equal(loaded.execution.backend, "auto");
      await assert.rejects(
        () => selectExecutionBackend(createBackendRegistry(), loaded),
        selectionError("auto"),
      );
    });

    writeFileSync(file, JSON.stringify({ execution: { backend: "bwrap" } }));
    await withBackendEnv("", async () => {
      const loaded = loadConfig(file);
      assert.equal(loaded.execution.backend, "bwrap");
      await assert.rejects(
        () => selectExecutionBackend(createBackendRegistry(), loaded),
        selectionError("bwrap"),
      );
    });

    writeFileSync(file, JSON.stringify({ execution: { backend: "" } }));
    await withBackendEnv(undefined, () => {
      assert.throws(() => loadConfig(file));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps selection failures off SANDBOX_START and allows optional preflight", async () => {
  const sandbox = new SandboxStartError("task-1", "bwrap missing", {
    cause: new Error("ENOENT"),
  });
  assert.equal(sandbox.code, "SANDBOX_START");
  assert.equal(sandbox.rpcCode, 1001);
  assert.equal(sandbox.taskId, "task-1");
  assert.match(sandbox.message, /SANDBOX_START task=task-1: bwrap missing/);
  assert.match(String(sandbox.cause), /ENOENT/);

  await withBackendEnv(undefined, async () => {
    const backend = new InProcessBackend();
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      const optional = await backend.preflight({ required: false });
      const required = await backend.preflight({ required: true });
      assert.equal(optional.available, true);
      assert.deepEqual(optional.reasons, []);
      assert.equal(required.id, "inprocess");
      assert.equal(required.details?.version, "n/a");
      assert.equal(required.details?.cgroup, "off");
      assert.deepEqual(lines, []);
    } finally {
      console.log = original;
    }
  });
});

it("logs one backend report when the app starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-backend-start-"));
  const config = loadConfig(resolve("config.example.yaml"));
  config.instance.data_root = dir;
  await withBackendEnv(undefined, async () => {
    const app = new App(config, { legacyLlm: null });
    try {
      const started = await captureLogs(() => app.start());
      const report = backendLine(started.lines);
      assert.equal(report.id, "inprocess");
      assert.equal(report.available, true);
      assert.equal(report.version, "n/a");
      assert.equal(report.cgroup, "off");
      assert.deepEqual(report.reasons, []);
    } finally {
      await app.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("does not substitute the test facade when selection fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-backend-facade-"));
  const config = loadConfig(resolve("config.example.yaml"));
  config.instance.data_root = dir;
  let calls = 0;
  try {
    await withBackendEnv("auto", () => {
      assert.throws(
        () =>
          new App(config, {
            legacyLlm: null,
            testFacadeFactory: () => {
              calls += 1;
              return Promise.reject(new Error("test facade"));
            },
          }),
        selectionError("auto"),
      );
    });
    assert.equal(calls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("serve exits on an unregistered backend instead of sandbox start", () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-backend-cli-"));
  const file = join(dir, "config.json");
  writeFileSync(
    file,
    JSON.stringify({
      instance: { data_root: join(dir, "data") },
      console: { listen: "127.0.0.1:0" },
      sources: [],
    }),
  );
  try {
    const result = spawnSync(process.execPath, [...nodeArgs, "serve", "--config", file], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, OPENSUPERAGENT_EXECUTION_BACKEND: "auto" },
    });
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Execution backend auto is not registered/);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /SANDBOX_START/);
    assert.doesNotMatch(result.stdout, /\[api\] listening/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps host env on cli and scrubEnv on operation", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-backend-shell-"));
  const backend = new InProcessBackend();
  const previousProbe = process.env.OSA_PROBE;
  const previousNode = process.env.NODE_OSA_PROBE;
  process.env.OSA_PROBE = "1";
  process.env.NODE_OSA_PROBE = "kept";
  try {
    const cli = await runShell(backend, "cli", shellProbe, dir);
    assert.equal(cli.exitCode, 0);
    assert.equal(cli.output, "1|kept|set");

    const operation = await runShell(backend, "operation", shellProbe, dir);
    assert.equal(operation.exitCode, 0);
    assert.equal(operation.output, "<unset>|kept|set");

    const started = Date.now();
    const unlimited = await runShell(backend, "operation", "sleep 0.3", dir, 0);
    assert.equal(unlimited.exitCode, 0);
    assert.ok(Date.now() - started >= 250);

    const cliUnlimited = await runShell(backend, "cli", "sleep 0.2", dir, 0);
    assert.equal(cliUnlimited.exitCode, 0);
    await assert.rejects(runShell(backend, "cli", "sleep 30", dir, 200), /timeout:200/);

    const killedAt = Date.now();
    const killed = await runShell(backend, "operation", "sleep 30", dir, 300);
    assert.equal(killed.exitCode, null);
    assert.ok(Date.now() - killedAt < 5_000);

    let ready!: () => void;
    const readyPromise = new Promise<void>((resolveReady) => {
      ready = resolveReady;
    });
    const pending = backend.shell().exec({
      taskId: "scope",
      source: "operation",
      command: "printf ready; sleep 30",
      cwd: dir,
      onData() {
        ready();
      },
    });
    await Promise.race([
      readyPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("operation shell did not start")), 5_000),
      ),
    ]);
    await backend.killScope("scope", "stop");
    assert.equal((await pending).exitCode, null);
  } finally {
    await backend.close();
    if (previousProbe === undefined) delete process.env.OSA_PROBE;
    else process.env.OSA_PROBE = previousProbe;
    if (previousNode === undefined) delete process.env.NODE_OSA_PROBE;
    else process.env.NODE_OSA_PROBE = previousNode;
    rmSync(dir, { recursive: true, force: true });
  }
});

function runShell(
  backend: InProcessBackend,
  source: "cli" | "operation",
  command: string,
  cwd: string,
  timeoutMs?: number,
): Promise<{ exitCode: number | null; output: string }> {
  const chunks: Buffer[] = [];
  return backend
    .shell()
    .exec({
      taskId: `${source}-${command.slice(0, 12)}`,
      source,
      command,
      cwd,
      timeoutMs,
      onData(chunk) {
        chunks.push(chunk);
      },
    })
    .then((result) => ({
      exitCode: result.exitCode,
      output: Buffer.concat(chunks).toString("utf8"),
    }));
}
