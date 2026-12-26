import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { subtaskCommand } from "../src/worker/subtask-command.js";
import { temporaryApp } from "./helpers/harness.js";

describe("Agent delegation", () => {
  it("lets a parent Worker spawn subtasks via _subtask, inherits observer thread, routes child results to parent, and cascades cancellation", async () => {
    const h = temporaryApp();
    try {
      const origin = h.app.submitConsole({
        text: "Coordinate feature",
        threadId: "console:coord-1",
      }).trigger;
      const parentId = h.app.routerTools.startTask({
        sessionId: "router",
        toolCallId: "p-1",
        runId: "r-p",
        triggerIds: [origin.id],
        definition: "coordinator",
        objective: "Coordinate implementation and QA",
      }).taskId;

      const prompt = h.app.resolveRun({ owner: parentId }).systemPrompt;
      assert.match(prompt, /- qa: /);
      assert.match(prompt, /_subtask spawn/);
      assert.doesNotMatch(prompt, /--depends-on/);
      const parentSes = h.app.sessions.ensureSession(parentId);
      // Clear parent's initial inbox item as if parent is currently running.
      h.app.store.inbox.markDone(
        h.app.store.inbox.listPending(parentId).map((i) => i.id),
      );
      h.app.store.tasks.transition(parentId, "pending", "active");

      const cmd = subtaskCommand({
        store: h.app.store,
        routerTools: h.app.routerTools,
        taskId: parentId,
        actorId: "owner",
        sessionId: parentSes.id,
        runId: () => "run-parent-1",
        hooks: h.app.hooks,
      });

      assert.throws(() => cmd.parseArguments!(["spawn", "--definition", "qa",
        "--objective", "test", "--depends-on", parentId]));
      assert.throws(() => cmd.parseArguments!(["spawn", "--json", JSON.stringify({
        definition: "qa", objective: "test", dependsOn: [parentId],
      })]), /Unsupported spawn argument/);

      // Independent delegations start immediately.
      const c1 = (
        await cmd.execute(
          "sub-spawn-1",
          cmd.parseArguments!([
            "spawn",
            "--definition",
            "qa",
            "--objective",
            "Run regression suite",
          ]),
        )
      ).details as { result: { taskId: string; created: boolean } };
      const child1Id = c1.result.taskId;

      const c2 = (
        await cmd.execute(
          "sub-spawn-2",
          cmd.parseArguments!([
            "spawn",
            "--definition",
            "review",
            "--objective",
            "Review the implementation",
          ]),
        )
      ).details as { result: { taskId: string; created: boolean } };
      const child2Id = c2.result.taskId;

      // Child inherits parent's thread as observer (never stealing executor role).
      assert.equal(h.app.store.tasks.isExecutor(parentId), true);
      assert.equal(h.app.store.tasks.isExecutor(child1Id), false);
      assert.deepEqual(h.app.store.tasks.listThreadIds(child1Id), [
        "console:coord-1",
      ]);

      // Parent cannot prematurely mark itself completed while children are open.
      const premature = h.app.workerControls.submitResult({
        taskId: parentId,
        sessionId: parentSes.id,
        runId: "run-parent-1",
        toolCallId: "premature-submit",
        outcome: "completed",
        notice: "Done",
        summary: "Done",
      });
      assert.equal(premature.ok, false);

      // Pause parent into waiting while children run.
      h.app.store.tasks.transition(parentId, "active", "waiting");

      // Child 1 completes: does NOT enqueue a user delivery, wakes the parent and leaves the other child alone.
      const deliveriesBefore = h.app.store.deliveries.listPending().length;
      const child1Ses = h.app.sessions.ensureSession(child1Id);
      h.app.store.inbox.markDone(
        h.app.store.inbox.listPending(child1Id).map((i) => i.id),
      );
      const child1Done = h.app.workerControls.submitResult({
        taskId: child1Id,
        sessionId: child1Ses.id,
        runId: "run-c1",
        toolCallId: "submit-c1",
        outcome: "completed",
        notice: "QA green",
        summary: "All 50 tests passed",
      });
      assert.equal(child1Done.ok, true);
      assert.equal(h.app.store.deliveries.listPending().length, deliveriesBefore);
      assert.equal(h.app.store.tasks.get(parentId)?.status, "pending");
      assert.equal(h.app.store.tasks.get(child2Id)?.status, "pending");
      assert.equal(h.app.store.inbox.listPending(child2Id).length, 1);
      assert.ok(
        h.app.store.inbox.listPending(parentId).some((item) => {
          const trig = h.app.store.triggers.get(item.triggerId);
          return trig?.preview.includes("All 50 tests passed");
        }),
      );

      // Stopping parent cascades cancellation to still-open child 2.
      h.app.routerTools.stopTask({
        sessionId: "router",
        toolCallId: "stop-parent",
        runId: "r-stop",
        taskId: parentId,
      });
      assert.equal(h.app.store.tasks.get(parentId)?.status, "cancelled");
      assert.equal(h.app.store.tasks.get(child2Id)?.status, "cancelled");
    } finally {
      await h.close();
    }
  });
});

it("reports a failed delegation once and leaves the next decision to the agent", async () => {
  const h = temporaryApp();
  const { app } = h;
  try {
    const trigger = app.submitConsole({ text: "investigate" }).trigger;
    const lead = app.routerTools.startTask({
      sessionId: "router", toolCallId: "lead", runId: "r", triggerIds: [trigger.id],
      definition: "coordinator", objective: "investigate",
    }).taskId;
    const { store } = app;
    store.inbox.markDone(store.inbox.listPending(lead).map((i) => i.id));
    const cmd = subtaskCommand({
      store, routerTools: app.routerTools, taskId: lead,
      sessionId: app.sessions.ensureSession(lead).id, runId: () => "r",
    });
    const spawn = (role: string) => cmd.execute(role, cmd.parseArguments!([
      "spawn", "--definition", role, "--objective", "investigate",
    ]));
    await spawn("qa");
    const first = store.tasks.listChildren(lead)[0]!;
    store.tasks.transition(lead, "pending", "waiting");
    const failure = {
      taskId: first.id, sessionId: app.sessions.ensureSession(first.id).id,
      runId: "r1", toolCallId: "end", outcome: "failed" as const,
      notice: "No fixture available", summary: "Missing data",
    };
    app.workerControls.submitResult(failure);
    app.workerControls.submitResult(failure);
    assert.equal(store.tasks.get(lead)?.status, "pending");
    assert.equal(store.tasks.listChildren(lead).length, 1);
    const reports = store.inbox.listPending(lead);
    assert.equal(reports.length, 1);
    assert.match(store.triggers.get(reports[0]!.triggerId)!.preview, /Missing data/);
    await spawn("research");
    assert.equal(store.tasks.listOpenChildren(lead)[0]?.definition.id, "research");
    await assert.rejects(cmd.execute("read", cmd.parseArguments!(["read", "--id", lead])), /direct subtask/);
  } finally { await h.close(); }
});

it("upgrades old plans without silently starting blocked work", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { MIGRATIONS } = await import("../src/storage/migrations.js");
  const db = new DatabaseSync(":memory:");
  try {
    for (const migration of MIGRATIONS.filter((m) => m.version <= 10)) db.exec(migration.sql);
    db.exec(`
      INSERT INTO triggers (id,source,external_id,payload_ref,preview,status,created_at)
        VALUES ('t','console','e','blob','work','routed','now');
      INSERT INTO tasks (id,owner_id,objective,definition,origin_trigger_id,workspace_path,status,created_at,updated_at)
        VALUES ('a','u','initial','{}','t','a','pending','now','now'),
               ('b','u','later','{}','t','b','pending','now','now');
      INSERT INTO task_dependencies VALUES ('b','a','completed','now');
      INSERT INTO inbox (id,target,trigger_id,status,created_at)
        VALUES ('ia','a','t','pending','now'),('ib','b','t','pending','now');
    `);
    db.exec(MIGRATIONS.find((m) => m.version === 11)!.sql);
    assert.equal(db.prepare("SELECT status FROM tasks WHERE id='b'").get()?.status, "waiting");
    assert.equal(db.prepare("SELECT target FROM inbox WHERE status='pending'").get()?.target, "a");
    assert.equal(db.prepare("SELECT count(*) AS n FROM inbox WHERE status='pending'").get()?.n, 1);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='task_dependencies'").get(), undefined);
  } finally { db.close(); }
});
