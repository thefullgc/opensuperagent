import { it } from "node:test";
import assert from "node:assert/strict";
import { spawn as realSpawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BwrapBackend } from "../src/execution/backend/bwrap/backend.js";
import { InProcessBackend } from "../src/execution/backend/index.js";
import type { SpawnLike } from "../src/execution/backend/bwrap/cgroup.js";
import { temporaryApp, eventually } from "./helpers/harness.js";

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function reap(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

async function waitForResults(
  h: ReturnType<typeof temporaryApp>,
  operationIds: string[],
): Promise<void> {
  if (operationIds.length === 0) return;
  await eventually(
    () =>
      operationIds.every((id) =>
        existsSync(`${h.app.paths.operationDir(id)}/result.json`),
      ),
    5_000,
  ).catch(() => {});
}

function task(h: ReturnType<typeof temporaryApp>, objective: string): string {
  const trigger = h.app.submitConsole({ text: objective }).trigger;
  return h.app.routerTools.startTask({
    sessionId: "router",
    runId: "test",
    toolCallId: `start:${objective}`,
    triggerIds: [trigger.id],
    definition: "coding",
    objective,
  }).taskId;
}

function submitRun(h: ReturnType<typeof temporaryApp>, owner: string): string {
  const session = h.app.store.sessions.getByOwner(owner);
  assert.ok(session);
  const run = h.app.store.runs.create(session.id);
  assert.equal(h.app.store.runs.transition(run.id, "pending", "submitted"), true);
  return run.id;
}

function ageRun(h: ReturnType<typeof temporaryApp>, runId: string, ageMs: number): void {
  h.app.store.db
    .prepare("UPDATE runs SET created_at = ? WHERE id = ?")
    .run(new Date(Date.now() - ageMs).toISOString(), runId);
}

function spyKill(app: ReturnType<typeof temporaryApp>["app"], steps: string[]) {
  const backend = (app as unknown as { backend: InProcessBackend }).backend;
  assert.ok(backend instanceof InProcessBackend);
  const kill = backend.killScope.bind(backend);
  backend.killScope = async (taskId: string, reason: string) => {
    steps.push(`kill:${taskId}:${reason}`);
    await kill(taskId, reason);
  };
}

it("max_turn_duration kills the task scope and still aborts an open handle", { timeout: 20_000 }, async () => {
  const steps: string[] = [];
  const h = temporaryApp((factory) => async (input) => {
    const handle = await factory(input);
    return {
      ...handle,
      async abort(reason?: string) {
        steps.push(`abort:${input.session.owner}:${reason ?? ""}`);
        await handle.abort(reason);
      },
    };
  });
  const pids: number[] = [];
  const operationIds: string[] = [];
  try {
    spyKill(h.app, steps);
    h.app.config.supervisor.max_turn_duration_sec = 30;

    const hidden = task(h, "hidden scope");
    h.app.sessions.ensureSession(hidden);
    const hiddenRun = submitRun(h, hidden);
    ageRun(h, hiddenRun, 120_000);
    const hiddenOp = h.app.runner.startBackground({
      taskId: hidden,
      cwd: h.app.store.tasks.get(hidden)!.workspacePath,
      cmd: "sleep 30",
    });
    assert.ok(hiddenOp.pgid && hiddenOp.pgid > 0);
    pids.push(hiddenOp.pgid);
    operationIds.push(hiddenOp.id);

    const open = task(h, "open scope");
    await h.app.sessions.open(open);
    const openRun = submitRun(h, open);
    ageRun(h, openRun, 60_000);
    const openOp = h.app.runner.startBackground({
      taskId: open,
      cwd: h.app.store.tasks.get(open)!.workspacePath,
      cmd: "sleep 30",
    });
    assert.ok(openOp.pgid && openOp.pgid > 0);
    pids.push(openOp.pgid);
    operationIds.push(openOp.id);

    const fresh = task(h, "fresh scope");
    await h.app.sessions.open(fresh);
    const freshRun = submitRun(h, fresh);
    const freshOp = h.app.runner.startBackground({
      taskId: fresh,
      cwd: h.app.store.tasks.get(fresh)!.workspacePath,
      cmd: "sleep 30",
    });
    assert.ok(freshOp.pgid && freshOp.pgid > 0);
    pids.push(freshOp.pgid);
    operationIds.push(freshOp.id);
    assert.equal(groupAlive(freshOp.pgid), true);

    await h.app.supervisor.check();

    assert.deepEqual(steps, [
      `kill:${hidden}:max_turn_duration`,
      `kill:${open}:max_turn_duration`,
      `abort:${open}:max_turn_duration`,
    ]);
    assert.equal(h.app.store.runs.get(hiddenRun)!.status, "aborted");
    assert.equal(h.app.store.runs.get(openRun)!.status, "aborted");
    assert.equal(h.app.store.runs.get(freshRun)!.status, "submitted");
    await eventually(() => !groupAlive(hiddenOp.pgid!) && !groupAlive(openOp.pgid!));
    assert.equal(groupAlive(freshOp.pgid), true);

    steps.length = 0;
    await h.app.sessions.get(fresh)!.abort("steer");
    assert.deepEqual(steps, [`abort:${fresh}:steer`]);
    assert.equal(groupAlive(freshOp.pgid), true);
  } finally {
    reap(pids);
    await waitForResults(h, operationIds);
    await h.close();
  }
});

it("onStop calls killScope before abort and runner.stop", { timeout: 20_000 }, async () => {
  const steps: string[] = [];
  const h = temporaryApp((factory) => async (input) => {
    const handle = await factory(input);
    return {
      ...handle,
      async abort(reason?: string) {
        steps.push(`abort:${input.session.owner}:${reason ?? ""}`);
        await handle.abort(reason);
      },
    };
  });
  const pids: number[] = [];
  const operationIds: string[] = [];
  try {
    spyKill(h.app, steps);
    const stop = h.app.runner.stop.bind(h.app.runner);
    h.app.runner.stop = (operationId: string) => {
      steps.push(`runner:${operationId}`);
      stop(operationId);
    };

    const id = task(h, "stop scope");
    await h.app.sessions.open(id);
    const op = h.app.runner.startBackground({
      taskId: id,
      cwd: h.app.store.tasks.get(id)!.workspacePath,
      cmd: "sleep 30",
    });
    assert.ok(op.pgid && op.pgid > 0 && groupAlive(op.pgid));
    pids.push(op.pgid);
    operationIds.push(op.id);

    h.app.routerTools.stopTask({
      sessionId: "router",
      runId: "test",
      toolCallId: "cancel-scope",
      taskId: id,
    });
    await eventually(
      () => steps.length === 3 && !groupAlive(op.pgid!),
    );
    assert.deepEqual(steps, [
      `kill:${id}:stop`,
      `abort:${id}:stop`,
      `runner:${op.id}`,
    ]);
    assert.equal(h.app.store.tasks.get(id)!.status, "cancelled");
    assert.equal(
      h.app.events.list(id).some((event) => event.kind === "stop"),
      true,
    );
  } finally {
    reap(pids);
    await waitForResults(h, operationIds);
    await h.close();
  }
});

it("inprocess killScope stops the cli process and leaves another task running", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-kill-cli-"));
  const backend = new InProcessBackend();
  const pids: number[] = [];
  const start = (taskId: string) => {
    let pid = 0;
    let ready!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const pending = backend.shell().exec({
      taskId,
      source: "cli",
      // Keep the reported PID as the only process in the group. A forked
      // sleep can remain visible on macOS until the orphan is reaped.
      command: "printf '%s' $$; exec sleep 30",
      cwd: dir,
      timeoutMs: 0,
      onData(chunk) {
        const text = chunk.toString("utf8").trim();
        if (/^\d+$/.test(text)) pid = Number(text);
        ready();
      },
    });
    return { pending, readyPromise, pid: () => pid };
  };
  try {
    const first = start("turn");
    const second = start("other");
    await first.readyPromise;
    await second.readyPromise;
    assert.ok(first.pid() > 0 && second.pid() > 0);
    pids.push(first.pid(), second.pid());
    assert.equal(groupAlive(first.pid()), true);
    assert.equal(groupAlive(second.pid()), true);

    await backend.killScope("turn", "max_turn_duration");
    await assert.rejects(first.pending, /aborted/);
    await eventually(() => !groupAlive(first.pid()), 5_000);
    assert.equal(groupAlive(second.pid()), true);

    await backend.killScope("other", "stop");
    await assert.rejects(second.pending, /aborted/);
    await eventually(() => !groupAlive(second.pid()), 5_000);
  } finally {
    reap(pids);
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("bwrap killScope stops the scoped process and leaves another task running", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-kill-bwrap-"));
  const spawn: SpawnLike = (_file, _args, options) =>
    realSpawn("/bin/sleep", ["30"], {
      detached: options.detached,
      stdio: options.stdio,
    });
  const backend = new BwrapBackend(
    {
      path: "/usr/bin/bwrap",
      minVersion: "0.12.0",
      runner: "shell",
      cgroup: false,
      memoryMax: "512M",
      cpuQuotaPercent: 50,
      pidsMax: 128,
      network: "deny",
    },
    { platform: "linux", spawn },
  );
  const pids: number[] = [];
  const start = (taskId: string) => {
    let pid = 0;
    const pending = backend.shell().exec({
      taskId,
      source: "cli",
      command: "sleep 30",
      cwd: dir,
      onData() {},
      onSpawn(seen) {
        pid = seen;
      },
    });
    return { pending, pid: () => pid };
  };
  try {
    const first = start("turn");
    const second = start("other");
    await eventually(() => first.pid() > 0 && second.pid() > 0);
    pids.push(first.pid(), second.pid());
    assert.equal(groupAlive(first.pid()), true);

    await backend.killScope("turn", "max_turn_duration");
    await assert.rejects(first.pending, /aborted/);
    await eventually(() => !groupAlive(first.pid()), 5_000);
    assert.equal(groupAlive(second.pid()), true);

    await backend.killScope("other", "stop");
    await assert.rejects(second.pending, /aborted/);
    await eventually(() => !groupAlive(second.pid()), 5_000);
  } finally {
    reap(pids);
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("bwrap killScope writes cgroup.kill and kills systemd scopes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-kill-cgroup-"));
  const calls: string[][] = [];
  const spawn: SpawnLike = (file, args) => {
    calls.push([file, ...args]);
    return { unref() {} } as unknown as ChildProcess;
  };
  const backend = new BwrapBackend(
    {
      path: "/usr/bin/bwrap",
      minVersion: "0.12.0",
      runner: "shell",
      cgroup: true,
      memoryMax: "512M",
      cpuQuotaPercent: 50,
      pidsMax: 128,
      network: "deny",
    },
    { platform: "linux", spawn },
  );
  const scope = "opensuperagent-task-1.scope";
  // Resident per-task state that killScope tears down.
  const internal = backend as unknown as {
    taskDirs: Map<string, string>;
    systemdScopes: Map<string, Set<string>>;
  };
  internal.taskDirs.set("task-1", dir);
  internal.systemdScopes.set("task-1", new Set([scope]));
  try {
    await backend.killScope("task-1", "max_turn_duration");
    assert.equal(readFileSync(join(dir, "cgroup.kill"), "utf8"), "1");
    assert.deepEqual(calls, [
      [
        "systemctl",
        "--user",
        "kill",
        scope,
        "--kill-whom=all",
        "--signal=SIGKILL",
      ],
    ]);
  } finally {
    internal.taskDirs.delete("task-1");
    internal.systemdScopes.delete("task-1");
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
