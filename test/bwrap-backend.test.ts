import { it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn as realSpawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import {
  BackendSelectionError,
  InProcessBackend,
  SandboxStartError,
} from "../src/execution/backend/index.js";
import { BWRAP_SPAWN_ENV, buildBwrapArgv } from "../src/execution/backend/bwrap/args.js";
import {
  BwrapBackend,
  type ResolvedBwrap,
} from "../src/execution/backend/bwrap/backend.js";
import {
  APPARMOR_SYSCTL_WARNING,
  apparmorProfile,
  compareVersions,
  parseVersion,
} from "../src/execution/backend/bwrap/capabilities.js";
import { formatCpuMax, parseMemoryMax, type SpawnLike } from "../src/execution/backend/bwrap/cgroup.js";
import {
  OUTPUT_FORWARD_LIMIT,
  readExitCode,
} from "../src/execution/backend/bwrap/spawn.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const nodeArgs = ["--import", import.meta.resolve("tsx"), cli];

function shellOptions(overrides: Partial<ResolvedBwrap> = {}): ResolvedBwrap {
  return {
    path: "/usr/bin/bwrap",
    minVersion: "0.12.0",
    runner: "shell",
    cgroup: false,
    memoryMax: "512M",
    cpuQuotaPercent: 50,
    pidsMax: 128,
    network: "deny",
    ...overrides,
  };
}

const executable = { isFile: true, mode: 0o755, executable: true };

function isHostUserShell(
  file: string,
  args: readonly string[],
  command: string,
): boolean {
  const base = file.slice(file.lastIndexOf("/") + 1);
  if (base !== "sh" && base !== "bash") return false;
  const flag = args.indexOf("-c");
  if (flag < 0) return false;
  return args[flag + 1] === command;
}

function mockChild(
  start: (parts: {
    stdout: PassThrough;
    stderr: PassThrough;
    status: PassThrough;
    emit: EventEmitter;
  }) => void,
  pid?: number,
): ChildProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const status = new PassThrough();
  const emit = new EventEmitter();
  const child = emit as unknown as ChildProcess;
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdio = [null, stdout, stderr, status];
  child.kill = () => true;
  if (pid !== undefined) child.pid = pid;
  setImmediate(() => start({ stdout, stderr, status, emit }));
  return child;
}

it("compares bubblewrap versions numerically", () => {
  assert.equal(parseVersion("nope"), null);
  assert.equal(parseVersion(""), null);
  assert.deepEqual(parseVersion("bubblewrap 0.12.0\n"), [0, 12, 0]);
  assert.deepEqual(parseVersion("0.9.0-1ubuntu0.3"), [0, 9, 0]);
  assert.equal(compareVersions("0.11.2", "0.12.0"), -1);
  assert.equal(compareVersions("0.9.0", "0.12.0"), -1);
  assert.equal(compareVersions("0.12.0", "0.12.0"), 0);
  assert.equal(compareVersions("bubblewrap 0.13.1", "0.12.0"), 1);
  assert.equal(compareVersions("not a version", "0.12.0"), null);
  assert.equal(parseMemoryMax("512M"), String(512 * 1024 * 1024));
  assert.equal(parseMemoryMax("1K"), "1024");
  assert.equal(formatCpuMax(50), "50000 100000");
  assert.equal(readExitCode('{"child-pid": 4}\n{"exit-code": 0}\n'), 0);
  assert.equal(readExitCode('{"child-pid": 4}\n'), undefined);
  assert.equal(readExitCode('{"exit-code": 42}\n'), 42);
});

it("snapshots bwrap argv for cli and operation", () => {
  const previous = process.env.OSA_ARGV_PROBE;
  process.env.OSA_ARGV_PROBE = "probe-value-not-in-argv";
  try {
    const workspace = "/real/workspace";
    const command = "printf hi";
    const cliArgv = buildBwrapArgv({
      bwrapPath: "/usr/bin/bwrap",
      workspace,
      source: "cli",
      command,
    });
    assert.deepEqual(cliArgv, [
      "/usr/bin/bwrap",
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
      workspace,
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
      "/usr/bin:/bin",
      "--setenv",
      "LANG",
      "C.UTF-8",
      "--setenv",
      "HOME",
      "/work",
      "--setenv",
      "TMPDIR",
      "/tmp",
      "--json-status-fd",
      "3",
      "--",
      "bash",
      "-c",
      command,
    ]);
    const operation = buildBwrapArgv({
      bwrapPath: "/usr/bin/bwrap",
      workspace,
      source: "operation",
      command,
    });
    assert.deepEqual(operation.slice(-3), ["sh", "-c", command]);
    for (const argv of [cliArgv, operation]) {
      assert.equal(argv.includes("--clearenv"), true);
      assert.equal(argv.includes("--unshare-net"), true);
      assert.equal(argv.includes("--die-with-parent"), true);
      assert.equal(argv.includes("--new-session"), true);
      assert.equal(argv.includes("--unshare-pid"), true);
      assert.equal(argv.includes("--share-net"), false);
      assert.equal(argv.includes("--not-a-security-boundary"), false);
      assert.equal(argv.includes("/sys"), false);
      assert.equal(argv.includes("probe-value-not-in-argv"), false);
      assert.equal(
        argv.some((part) => part.includes("probe-value-not-in-argv")),
        false,
      );
      if (process.env.HOME && process.env.HOME !== "/work") {
        assert.equal(argv.includes(process.env.HOME), false);
      }
    }
    assert.match(apparmorProfile("/usr/bin/bwrap"), /profile bwrap \/usr\/bin\/bwrap flags=\(unconfined\)/);
    assert.match(apparmorProfile("/usr/bin/bwrap"), /userns,/);
  } finally {
    if (previous === undefined) delete process.env.OSA_ARGV_PROBE;
    else process.env.OSA_ARGV_PROBE = previous;
  }
});

it("rejects an explicit bwrap backend on non-linux without spawning", async () => {
  let calls = 0;
  const backend = new BwrapBackend(shellOptions(), {
    platform: "darwin",
    spawn: () => {
      calls += 1;
      throw new Error("spawn");
    },
  });
  await assert.rejects(
    () => backend.preflight({ required: true }),
    (err: unknown) => {
      assert.ok(err instanceof BackendSelectionError);
      assert.equal(err instanceof SandboxStartError, false);
      assert.equal(err.code, "BACKEND_SELECTION");
      assert.equal(err.report.id, "bwrap");
      assert.match(err.report.reasons.join("\n"), /Linux/);
      assert.match(err.message, /Linux/);
      return true;
    },
  );
  const optional = await backend.preflight({ required: false });
  assert.equal(optional.available, false);
  assert.equal(optional.reasons.length > 0, true);
  await assert.rejects(
    () =>
      backend.shell().exec({
        taskId: "task-mac",
        source: "cli",
        command: "echo should-not-run",
        cwd: tmpdir(),
        onData() {},
      }),
    (err: unknown) => {
      assert.ok(err instanceof BackendSelectionError);
      assert.equal(err.code, "BACKEND_SELECTION");
      assert.equal(err instanceof SandboxStartError, false);
      return true;
    },
  );
  assert.equal(calls, 0);
  if (process.platform !== "linux") {
    const host = new BwrapBackend(shellOptions());
    await assert.rejects(
      () => host.preflight({ required: true }),
      (err: unknown) => {
        assert.ok(err instanceof BackendSelectionError);
        assert.equal(err.report.id, "bwrap");
        assert.equal(err.code, "BACKEND_SELECTION");
        return true;
      },
    );
  }
});

it("rejects an unqualified bwrap path for shell and session", async () => {
  for (const runner of ["shell", "session"] as const) {
    let calls = 0;
    const backend = new BwrapBackend(shellOptions({ path: "bwrap", runner }), {
      platform: "linux",
      spawn: () => {
        calls += 1;
        throw new Error("spawn");
      },
    });
    await assert.rejects(
      () => backend.preflight({ required: true }),
      (err: unknown) => {
        assert.ok(err instanceof BackendSelectionError);
        assert.equal(err.code, "BACKEND_SELECTION");
        assert.equal(err instanceof SandboxStartError, false);
        assert.match(err.report.reasons[0] ?? "", /unqualified/);
        return true;
      },
    );
    assert.equal(calls, 0);
  }
});

it("rejects old, setuid, and unparseable bwrap binaries at selection", async () => {
  const versionCase = async (
    stdout: string,
    pattern: RegExp,
  ) => {
    const calls: string[][] = [];
    const spawn: SpawnLike = (file, args) => {
      calls.push([file, ...args]);
      return mockChild(({ stdout: out, stderr, emit }) => {
        out.end(stdout);
        stderr.end();
        emit.emit("close", 0, null);
      });
    };
    const backend = new BwrapBackend(shellOptions(), {
      platform: "linux",
      stat: () => executable,
      spawn,
    });
    await assert.rejects(
      () => backend.preflight({ required: true }),
      (err: unknown) => {
        assert.ok(err instanceof BackendSelectionError);
        assert.equal(err.code, "BACKEND_SELECTION");
        assert.equal(err instanceof SandboxStartError, false);
        assert.match(err.report.reasons[0] ?? "", pattern);
        return true;
      },
    );
    assert.equal(calls.some((call) => call.includes("true")), false);
  };
  await versionCase("bubblewrap 0.11.2\n", /0\.11\.2/);
  await versionCase("bubblewrap\n", /no x\.y\.z/);

  let spawned = 0;
  const setuid = new BwrapBackend(shellOptions(), {
    platform: "linux",
    stat: () => ({ isFile: true, mode: 0o4755, executable: true }),
    spawn: () => {
      spawned += 1;
      throw new Error("spawn");
    },
  });
  await assert.rejects(
    () => setuid.preflight({ required: true }),
    (err: unknown) => {
      assert.ok(err instanceof BackendSelectionError);
      assert.match(err.report.reasons[0] ?? "", /setuid/);
      return true;
    },
  );
  assert.equal(spawned, 0);

  const lowFloor = new BwrapBackend(shellOptions({ minVersion: "0.9.0" }), {
    platform: "linux",
    stat: () => executable,
    spawn: () => {
      throw new Error("spawn");
    },
  });
  await assert.rejects(
    () => lowFloor.preflight({ required: true }),
    /0\.12\.0/,
  );
});

it("points an AppArmor user-namespace denial at the profile", async () => {
  const spawn: SpawnLike = (_file, args) =>
    mockChild(({ stdout, stderr, emit }) => {
      if (args[0] === "--version") {
        stdout.end("bubblewrap 0.12.0\n");
        stderr.end();
        emit.emit("close", 0, null);
        return;
      }
      stdout.end();
      stderr.end("bwrap: No permissions to create new namespace\n");
      emit.emit("close", 1, null);
    });
  const backend = new BwrapBackend(shellOptions(), {
    platform: "linux",
    stat: () => executable,
    spawn,
  });
  await assert.rejects(
    () => backend.preflight({ required: true }),
    (err: unknown) => {
      assert.ok(err instanceof BackendSelectionError);
      assert.equal(err.code, "BACKEND_SELECTION");
      assert.equal(err instanceof SandboxStartError, false);
      const reason = err.report.reasons.join("\n");
      assert.match(reason, /No permissions to create new namespace/);
      assert.match(reason, new RegExp(APPARMOR_SYSCTL_WARNING.replace(/[.]/g, "\\.")));
      assert.match(reason, /apparmor_parser -r \/etc\/apparmor\.d\/bwrap/);
      assert.match(reason, /profile bwrap \/usr\/bin\/bwrap flags=\(unconfined\)/);
      assert.match(reason, /\n {2}userns,/);
      return true;
    },
  );

  const mountSpawn: SpawnLike = (_file, args) =>
    mockChild(({ stdout, stderr, emit }) => {
      if (args[0] === "--version") {
        stdout.end("bubblewrap 0.13.1\n");
        stderr.end();
        emit.emit("close", 0, null);
        return;
      }
      stdout.end();
      stderr.end("bwrap: Can't find source path /usr: No such file or directory\n");
      emit.emit("close", 1, null);
    });
  const missingUsr = new BwrapBackend(shellOptions(), {
    platform: "linux",
    stat: () => executable,
    spawn: mountSpawn,
  });
  await assert.rejects(
    () => missingUsr.preflight({ required: true }),
    (err: unknown) => {
      assert.ok(err instanceof BackendSelectionError);
      assert.equal(err.code, "BACKEND_SELECTION");
      assert.doesNotMatch(err.report.reasons.join("\n"), /apparmor_restrict_unprivileged_userns/);
      assert.match(err.report.reasons[0] ?? "", /Can't find source path/);
      return true;
    },
  );
});

it("accepts 0.12.0 and 0.13.1 and rejects runner session without running a command", async () => {
  for (const version of ["0.12.0", "0.13.1"]) {
    const spawn: SpawnLike = (_file, args) =>
      mockChild(({ stdout, stderr, emit }) => {
        stdout.end(args[0] === "--version" ? `bubblewrap ${version}\n` : "");
        stderr.end();
        emit.emit("close", 0, null);
      });
    const backend = new BwrapBackend(shellOptions(), {
      platform: "linux",
      stat: () => executable,
      spawn,
    });
    const report = await backend.preflight({ required: true });
    assert.equal(report.available, true);
    assert.equal(report.id, "bwrap");
    assert.deepEqual(report.reasons, []);
    assert.equal(report.details?.version, version);
    assert.equal(report.details?.cgroup, "off");
    assert.equal(report.details?.userns, "ok");
    await backend.close();
  }

  const dir = mkdtempSync(join(tmpdir(), "osa-bwrap-session-"));
  const sentinel = join(dir, "host-sentinel");
  const command = `touch ${sentinel}`;
  const calls: string[][] = [];
  try {
    const spawn: SpawnLike = (file, args, options) => {
      calls.push([file, ...args]);
      if (isHostUserShell(file, args, command)) return realSpawn(file, args, options);
      return mockChild(({ stdout, stderr, emit }) => {
        stdout.end(args[0] === "--version" ? "bubblewrap 0.12.0\n" : "");
        stderr.end();
        emit.emit("close", 0, null);
      });
    };
    const backend = new BwrapBackend(shellOptions({ runner: "session" }), {
      platform: "linux",
      stat: () => executable,
      spawn,
    });
    await assert.rejects(
      () => backend.preflight({ required: true }),
      (err: unknown) => {
        assert.ok(err instanceof BackendSelectionError);
        assert.equal(err.code, "BACKEND_SELECTION");
        assert.equal(err instanceof SandboxStartError, false);
        assert.match(err.report.reasons.join("\n"), /session/);
        assert.match(err.report.reasons.join("\n"), /will not fall back to inprocess/);
        return true;
      },
    );
    await assert.rejects(
      () =>
        backend.shell().exec({
          taskId: "task-session",
          source: "cli",
          command,
          cwd: dir,
          onData() {},
        }),
      (err: unknown) => {
        assert.ok(err instanceof BackendSelectionError);
        assert.equal(err instanceof SandboxStartError, false);
        assert.equal(err.code, "BACKEND_SELECTION");
        return true;
      },
    );
    assert.equal(existsSync(sentinel), false);
    assert.equal(calls.some((call) => call.includes(command)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("turns spawn ENOENT and a missing exit-code into SandboxStartError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-bwrap-start-"));
  const sentinel = join(dir, "host-sentinel");
  const command = `touch ${sentinel}`;
  const cases: Array<"enoent" | "no-exit-code"> = ["enoent", "no-exit-code"];
  try {
    for (const behavior of cases) {
      const calls: { file: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
      const spawn: SpawnLike = (file, args, options) => {
        calls.push({ file, args: [...args], env: options.env });
        if (isHostUserShell(file, args, command)) return realSpawn(file, args, options);
        if (behavior === "enoent") {
          return mockChild(({ emit }) => {
            emit.emit(
              "error",
              Object.assign(new Error("spawn /usr/bin/bwrap ENOENT"), { code: "ENOENT" }),
            );
          });
        }
        return mockChild(({ stdout, stderr, status, emit }) => {
          status.end('{"child-pid": 9}\n');
          stderr.end("bwrap: setup failed\n");
          stdout.end();
          emit.emit("close", 1, null);
        }, 5150);
      };
      const backend = new BwrapBackend(shellOptions(), {
        platform: "linux",
        spawn,
      });
      await assert.rejects(
        () =>
          backend.shell().exec({
            taskId: "task-start",
            source: behavior === "enoent" ? "cli" : "operation",
            command,
            cwd: dir,
            onData() {},
          }),
        (err: unknown) => {
          assert.ok(err instanceof SandboxStartError);
          assert.equal(err instanceof BackendSelectionError, false);
          assert.equal(err.code, "SANDBOX_START");
          assert.equal(err.taskId, "task-start");
          assert.match(err.message, /SANDBOX_START task=task-start/);
          if (behavior === "enoent") assert.match(err.reason, /ENOENT/);
          else assert.match(err.reason, /exit-code/);
          return true;
        },
      );
      assert.equal(existsSync(sentinel), false);
      assert.equal(
        calls.some((call) => isHostUserShell(call.file, call.args, command)),
        false,
      );
      assert.equal(calls[0]?.file, "/usr/bin/bwrap");
      assert.deepEqual(calls[0]?.env, BWRAP_SPAWN_ENV);
      assert.equal(calls[0]?.env === process.env, false);
      const tail = calls[0]?.args.slice(-3);
      assert.deepEqual(
        tail,
        [behavior === "enoent" ? "bash" : "sh", "-c", command],
      );
      await backend.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps the host probe in inprocess printenv and out of bwrap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-bwrap-env-"));
  const previousProbe = process.env.OSA_PROBE;
  const previousNode = process.env.NODE_OSA_PROBE;
  process.env.OSA_PROBE = "1";
  process.env.NODE_OSA_PROBE = "kept";
  const inprocess = new InProcessBackend();
  try {
    const seen = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      inprocess
        .shell()
        .exec({
          taskId: "probe",
          source: "cli",
          command: "printenv OSA_PROBE",
          cwd: dir,
          onData(chunk) {
            chunks.push(chunk);
          },
        })
        .then(() => resolve(Buffer.concat(chunks).toString("utf8")))
        .catch(reject);
    });
    assert.equal(seen.trim(), "1");

    let captured: NodeJS.ProcessEnv | undefined;
    const spawn: SpawnLike = (file, args, options) => {
      captured = options.env;
      if (isHostUserShell(file, args, "printenv")) {
        return realSpawn(file, args, options);
      }
      return mockChild(({ stdout, status, emit }) => {
        const env = options.env ?? {};
        stdout.end(
          Object.entries(env)
            .map(([key, value]) => `${key}=${value ?? ""}`)
            .join("\n"),
        );
        status.end('{"exit-code":0}\n');
        emit.emit("close", 0, null);
      }, 77);
    };
    const backend = new BwrapBackend(shellOptions(), { platform: "linux", spawn });
    const chunks: Buffer[] = [];
    const result = await backend.shell().exec({
      taskId: "probe",
      source: "cli",
      command: "printenv",
      cwd: dir,
      onData(chunk) {
        chunks.push(chunk);
      },
    });
    const output = Buffer.concat(chunks).toString("utf8");
    assert.equal(result.exitCode, 0);
    assert.deepEqual(captured, BWRAP_SPAWN_ENV);
    assert.equal(captured === process.env, false);
    assert.equal("OSA_PROBE" in (captured ?? {}), false);
    assert.equal("NODE_OSA_PROBE" in (captured ?? {}), false);
    assert.doesNotMatch(output, /OSA_PROBE/);
    assert.doesNotMatch(output, /NODE_OSA_PROBE/);
    assert.match(output, /PATH=\/usr\/bin:\/bin/);
    await backend.close();
  } finally {
    await inprocess.close();
    if (previousProbe === undefined) delete process.env.OSA_PROBE;
    else process.env.OSA_PROBE = previousProbe;
    if (previousNode === undefined) delete process.env.NODE_OSA_PROBE;
    else process.env.NODE_OSA_PROBE = previousNode;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("returns operation timeouts and rejects cli abort without SandboxStartError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-bwrap-kill-"));
  const spawn: SpawnLike = () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const status = new PassThrough();
    const emit = new EventEmitter();
    const child = emit as unknown as ChildProcess;
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdio = [null, stdout, stderr, status];
    child.kill = () => {
      setImmediate(() => emit.emit("close", null, "SIGKILL"));
      return true;
    };
    setImmediate(() => {
      status.write('{"child-pid": 3}\n');
    });
    return child;
  };
  const backend = new BwrapBackend(shellOptions(), { platform: "linux", spawn });
  try {
    const timed = await backend.shell().exec({
      taskId: "task-timeout",
      source: "operation",
      command: "sleep 30",
      cwd: dir,
      timeoutMs: 200,
      onData() {},
    });
    assert.equal(timed.timedOut, true);
    assert.equal(timed.exitCode, null);
    assert.equal(timed.signal, "SIGKILL");

    const abort = new AbortController();
    const pending = backend.shell().exec({
      taskId: "task-abort",
      source: "cli",
      command: "sleep 30",
      cwd: dir,
      signal: abort.signal,
      onData() {},
    });
    setTimeout(() => abort.abort(), 20);
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, "aborted");
      assert.equal(err instanceof SandboxStartError, false);
      assert.equal(err instanceof BackendSelectionError, false);
      return true;
    });
  } finally {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("discards output past the retention cap without stalling", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-bwrap-cap-"));
  try {
    const spawn: SpawnLike = () =>
      mockChild(({ stdout, status, emit }) => {
        stdout.end(Buffer.alloc(OUTPUT_FORWARD_LIMIT + 200_000, 0x61));
        status.end('{"exit-code":0}\n');
        emit.emit("close", 0, null);
      }, 88);
    const backend = new BwrapBackend(shellOptions(), { platform: "linux", spawn });
    const chunks: Buffer[] = [];
    const result = await backend.shell().exec({
      taskId: "cap",
      source: "operation",
      command: "printf big",
      cwd: dir,
      onData(chunk) {
        chunks.push(chunk);
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(Buffer.concat(chunks).length, OUTPUT_FORWARD_LIMIT);
    await backend.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not build a facade through bwrap until session deps exist", () => {
  let calls = 0;
  const backend = new BwrapBackend(shellOptions(), {
    platform: "linux",
    spawn: () => {
      calls += 1;
      throw new Error("spawn");
    },
  });
  assert.throws(() => backend.facadeFactory(), /session dependencies/);
  assert.equal(calls, 0);
});

it("parses a bwrap block without making it the example default", () => {
  const example = loadConfig(resolve("config.example.yaml"));
  assert.equal(example.execution.backend, undefined);
  assert.equal(example.execution.bwrap, undefined);
  const dir = mkdtempSync(join(tmpdir(), "osa-bwrap-config-"));
  const file = join(dir, "config.json");
  try {
    writeFileSync(
      file,
      JSON.stringify({
        execution: {
          backend: "bwrap",
          bwrap: { cgroup: true, network: "deny" },
        },
      }),
    );
    const loaded = loadConfig(file);
    assert.equal(loaded.execution.backend, "bwrap");
    assert.equal(loaded.execution.bwrap?.path, "/usr/bin/bwrap");
    assert.equal(loaded.execution.bwrap?.min_version, "0.12.0");
    assert.equal(loaded.execution.bwrap?.runner, "shell");
    assert.equal(loaded.execution.bwrap?.cgroup, true);
    assert.equal(loaded.execution.bwrap?.memory_max, "512M");
    assert.equal(loaded.execution.bwrap?.cpu_quota_percent, 50);
    assert.equal(loaded.execution.bwrap?.pids_max, 128);
    assert.equal(loaded.execution.bwrap?.network, "deny");
    writeFileSync(
      file,
      JSON.stringify({ execution: { bwrap: { network: "allow" } } }),
    );
    assert.throws(() => loadConfig(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("serve prints bwrap selection reasons and does not listen", () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-bwrap-cli-"));
  const file = join(dir, "config.json");
  writeFileSync(
    file,
    JSON.stringify({
      instance: { data_root: join(dir, "data") },
      execution: {
        backend: "bwrap",
        bwrap: { path: "/no/such/bwrap" },
      },
      console: { listen: "127.0.0.1:0" },
      sources: [],
    }),
  );
  const env = { ...process.env };
  delete env.OPENSUPERAGENT_EXECUTION_BACKEND;
  try {
    const result = spawnSync(process.execPath, [...nodeArgs, "serve", "--config", file], {
      encoding: "utf8",
      timeout: 20_000,
      env,
    });
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Execution backend bwrap is unavailable/);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /SANDBOX_START/);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /not registered/);
    assert.doesNotMatch(result.stdout, /\[api\] listening/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
