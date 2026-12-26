import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { subtaskCommand } from "../src/worker/subtask-command.js";
import { temporaryApp } from "./helpers/harness.js";

describe("Phase 2 multi-worker collaboration and subtask DAG", () => {
  it("rejects DAG cycles and self-dependencies", async () => {
    const h = temporaryApp();
    try {
      const t = h.app.submitConsole({ text: "dag root" }).trigger;
      const a = h.app.routerTools.startTask({
        sessionId: "s",
        toolCallId: "a",
        runId: "r",
        triggerIds: [t.id],
        definition: "research",
        objective: "Step A",
      }).taskId;
      const b = h.app.routerTools.startTask({
        sessionId: "s",
        toolCallId: "b",
        runId: "r",
        triggerIds: [t.id],
        definition: "coding",
        objective: "Step B",
        dependsOn: [a],
      }).taskId;
      const c = h.app.routerTools.startTask({
        sessionId: "s",
        toolCallId: "c",
        runId: "r",
        triggerIds: [t.id],
        definition: "review",
        objective: "Step C",
        dependsOn: [b],
      }).taskId;

      assert.throws(
        () => h.app.store.tasks.addDependency(a, a),
        /cannot depend on itself/,
      );
      assert.throws(
        () => h.app.store.tasks.addDependency(a, c),
        /Cycle detected/,
      );
    } finally {
      await h.close();
    }
  });

  it("blocks downstream tasks until upstream dependencies complete, injects upstream results, and propagates required failures", async () => {
    const h = temporaryApp();
    await h.api.start();
    try {
      const origin = h.app.submitConsole({ text: "Build & verify feature" }).trigger;
      const researchId = h.app.routerTools.startTask({
        sessionId: "r-ses",
        toolCallId: "tc-1",
        runId: "r-1",
        triggerIds: [origin.id],
        definition: "research",
        objective: "Investigate architecture",
      }).taskId;
      const codingId = h.app.routerTools.startTask({
        sessionId: "r-ses",
        toolCallId: "tc-2",
        runId: "r-1",
        triggerIds: [origin.id],
        definition: "coding",
        objective: "Implement changes",
        dependsOn: [researchId],
      }).taskId;
      const cleanupId = h.app.routerTools.startTask({
        sessionId: "r-ses",
        toolCallId: "tc-3",
        runId: "r-1",
        triggerIds: [origin.id],
        definition: "docs",
        objective: "Summarize regardless of outcome",
        dependsOn: [{ taskId: codingId, condition: "settled" }],
      }).taskId;
      const reviewId = h.app.routerTools.startTask({
        sessionId: "r-ses",
        toolCallId: "tc-4",
        runId: "r-1",
        triggerIds: [origin.id],
        definition: "review",
        objective: "Review completed code",
        dependsOn: [{ taskId: codingId, condition: "completed" }],
      }).taskId;

      // Downstream tasks are blocked by DAG and must not be ticked yet.
      assert.equal(h.app.store.tasks.hasUnsatisfiedDependencies(codingId), true);
      assert.equal(await h.app.workerLoop.tick(codingId), false);
      assert.equal(await h.app.workerLoop.tick(reviewId), false);

      // Complete upstream research task -> coding unlocks with upstream summary!
      const researchSes = h.app.sessions.ensureSession(researchId);
      h.app.store.inbox.markDone(
        h.app.store.inbox.listPending(researchId).map((i) => i.id),
      );
      const submitA = h.app.workerControls.submitResult({
        taskId: researchId,
        sessionId: researchSes.id,
        runId: "run-a",
        toolCallId: "sub-a",
        outcome: "completed",
        notice: "Research done",
        summary: "Found key module at src/app.ts",
      });
      assert.equal(submitA.ok, true);
      assert.equal(h.app.store.tasks.hasUnsatisfiedDependencies(codingId), false);
      const codingPending = h.app.store.inbox.listPending(codingId);
      assert.ok(
        codingPending.some((i) => {
          const trig = h.app.store.triggers.get(i.triggerId);
          return trig?.preview.includes("Found key module at src/app.ts");
        }),
      );

      // Fail coding -> review (condition='completed') auto-fails; cleanup (condition='settled') unblocks!
      const codingSes = h.app.sessions.ensureSession(codingId);
      h.app.workerControls.submitResult({
        taskId: codingId,
        sessionId: codingSes.id,
        runId: "run-b",
        toolCallId: "sub-b",
        outcome: "failed",
        notice: "Tests failed",
        summary: "Compilation error",
      });
      assert.equal(h.app.store.tasks.get(reviewId)?.status, "failed");
      assert.equal(h.app.store.tasks.get(cleanupId)?.status, "pending");
      assert.equal(
        h.app.store.tasks.hasUnsatisfiedDependencies(cleanupId),
        false,
      );

      // DAG HTTP endpoint exposes all 4 connected nodes and 3 edges.
      const dagRes = await fetch(`${h.api.url}/api/tasks/${researchId}/dag`);
      assert.equal(dagRes.status, 200);
      const dag = (await dagRes.json()) as {
        rootTaskId: string;
        tasks: { id: string }[];
        edges: { taskId: string; dependsOnTaskId: string }[];
      };
      assert.equal(dag.tasks.length, 4);
      assert.equal(dag.edges.length, 3);
    } finally {
      await h.close();
    }
  });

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
        definition: "coding",
        objective: "Coordinate implementation and QA",
      }).taskId;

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

      // Spawn child 1 (qa) and child 2 (review) depending on child 1.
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
            "Review test results",
            "--depends-on",
            child1Id,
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

      // Child 1 completes: does NOT enqueue a user delivery, wakes parent & unblocks child 2!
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
      assert.equal(
        h.app.store.tasks.hasUnsatisfiedDependencies(child2Id),
        false,
      );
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
