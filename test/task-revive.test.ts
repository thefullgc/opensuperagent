import { it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { temporaryApp } from "./helpers/harness.js";

const THREAD = "thread-revive";

type Harness = ReturnType<typeof temporaryApp>;

function finishedTask(
  h: Harness,
  status: "completed" | "failed" | "cancelled",
) {
  const { app } = h;
  const definition = app.store.catalog.getDefinition("coding")!;
  app.store.threads.ensure({ id: THREAD, source: "console" });
  const task = app.store.tasks.insert({
    ownerId: "owner",
    objective: "keep the original objective",
    definition,
    originTriggerId: "fixture",
    workspacePath: join(h.dir, `workspace-${status}`),
    status: "active",
  });
  app.store.tasks.addSubscription(task.id, THREAD, "executor");
  app.store.tasks.complete(task.id, ["active"], status, {
    outcome: status === "failed" ? "failed" : "completed",
    notice: "previous round",
    summary: "previous round summary",
  });
  return task;
}

function message(h: Harness, externalId: string) {
  return h.app.submitExternal({
    source: "console",
    externalId,
    threadId: THREAD,
    actorId: "owner",
    preview: "please continue",
    payload: { text: "please continue" },
  });
}

it("reopens a completed Task instead of starting a second one", () => {
  const h = temporaryApp();
  const task = finishedTask(h, "completed");

  const result = message(h, "revive-completed");

  assert.equal(result.decision?.kind, "task");
  if (result.decision?.kind !== "task") throw new Error("expected task");
  assert.equal(result.decision.taskId, task.id);
  assert.equal(result.decision.revive, true);
  assert.equal(h.app.store.tasks.get(task.id)!.status, "pending");
  assert.equal(h.app.store.inbox.listPending(task.id).length, 1);
});

it("reopens a failed Task the same way", () => {
  const h = temporaryApp();
  const task = finishedTask(h, "failed");

  const result = message(h, "revive-failed");

  assert.equal(result.decision?.kind, "task");
  assert.equal(h.app.store.tasks.get(task.id)!.status, "pending");
  assert.equal(h.app.store.inbox.listPending(task.id).length, 1);
});

it("leaves a cancelled Task closed and lets the Router start a new one", () => {
  const h = temporaryApp();
  const task = finishedTask(h, "cancelled");

  const result = message(h, "revive-cancelled");

  assert.equal(result.decision?.kind, "router");
  assert.equal(h.app.store.tasks.get(task.id)!.status, "cancelled");
  assert.equal(h.app.store.inbox.listPending(task.id).length, 0);
});
