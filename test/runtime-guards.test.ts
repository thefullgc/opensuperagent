import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { App } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { temporaryApp } from "./helpers/harness.js";

it("loads Pizza and retains input until a production LLM is configured", async () => {
  const dir = mkdtempSync(join(tmpdir(), "osa-unconfigured-"));
  const config = loadConfig(resolve("config.example.yaml"));
  config.instance.data_root = dir;
  const app = new App(config, { legacyLlm: null });
  try {
    await app.start();
    assert.equal(app.engineMode, "pizza");
    app.submitConsole({ text: "This input must wait for a configured model" });
    await app.pump();
    assert.equal(app.agentMode, "unconfigured");
    assert.equal(app.store.tasks.list().length, 0);
    assert.equal(app.store.inbox.listPending("router").length, 1);
    assert.equal(app.store.runs.listIncomplete().length, 0);
  } finally {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("remembers a cross-channel conversation when Router forwards its first message to an existing Task", async () => {
  const h = temporaryApp();
  try {
    h.app.settings.saveAdapter("webhook", {
      enabled: true,
      secret: "inbound-test",
      outboundSecret: "outbound-test",
      callbackUrl: "http://127.0.0.1:1/callback",
    });
    const origin = h.app.submitConsole({ text: "Existing goal" }).trigger;
    const task = h.app.routerTools.startTask({
      sessionId: "router",
      runId: "test",
      toolCallId: "start-cross",
      triggerIds: [origin.id],
      definition: "coding",
      objective: "Existing goal",
    });
    const first = h.app.submitExternal({
      source: "webhook",
      externalId: "cross-1",
      threadId: "webhook:cross-channel",
      actorId: "ci",
      preview: "Related external context",
      payload: { text: "Related external context" },
    });
    assert.equal(first.decision?.kind, "router");
    h.app.routerTools.sendToTask({
      sessionId: "router",
      runId: "test",
      toolCallId: "link-cross",
      taskId: task.taskId,
      triggerIds: [first.trigger.id],
    });
    const next = h.app.submitExternal({
      source: "webhook",
      externalId: "cross-2",
      threadId: "webhook:cross-channel",
      actorId: "ci",
      preview: "Follow-up",
      payload: { text: "Follow-up" },
    });
    assert.deepEqual(next.decision, { kind: "task", taskId: task.taskId });
    assert.equal(h.app.store.tasks.list().length, 1);
  } finally {
    await h.close();
  }
});

it("sends one Router reply per incoming message and rejects replaying a prior Run's trigger", async () => {
  const { executeRouterTool } = await import("../src/llm/tools-router.js");
  const h = temporaryApp();
  try {
    const first = h.app.submitConsole({ text: "hihi" }).trigger;
    const session = await h.app.sessions.open("router");
    const batch = h.app.sessions.beginRun("router", () => "hihi")!;
    const reply = (
      runId: string,
      toolCallId: string,
      triggerId: string,
      content: string,
    ) =>
      executeRouterTool({
        tools: h.app.routerTools,
        store: h.app.store,
        sessionId: session.session.id,
        runId,
        toolCallId,
        name: "reply",
        args: { triggerId, content },
      });
    const sent = await reply(batch.run.id, "first-reply", first.id, "Hello");
    const repeated = await reply(
      batch.run.id,
      "model-repeats-reply",
      first.id,
      "Repeated greeting",
    );
    assert.deepEqual(repeated, sent);
    assert.equal(h.app.store.deliveries.listPending().length, 1);
    assert.equal(h.app.store.deliveries.listPending()[0]!.content, "Hello");
    h.app.store.runs.transition(batch.run.id, "pending", "submitted");
    h.app.store.runs.transition(batch.run.id, "submitted", "completed");
    h.app.store.inbox.markDone(batch.items.map((i) => i.id));
    const second = h.app.submitConsole({ text: "haha" }).trigger;
    const next = h.app.sessions.beginRun("router", () => "haha")!;
    const replayed = (await reply(
      next.run.id,
      "history-replays-first-trigger",
      first.id,
      "Old input must not get another reply",
    )) as { error: string };
    assert.match(replayed.error, /current Router Run/);
    await reply(next.run.id, "second-reply", second.id, "Haha");
    assert.equal(h.app.store.deliveries.listPending().length, 2);
  } finally {
    await h.close();
  }
});

it("fails Router inputs visibly once instead of retrying forever when the session cannot open", async () => {
  const h = temporaryApp(() => async () => {
    throw new Error("provider config broken");
  });
  try {
    await h.app.start();
    const submitted = h.app.submitConsole({ text: "hello there" });
    for (let i = 0; i < 6; i++) await h.app.pump();

    // The input is consumed with a visible error reply, not stuck in pending.
    assert.equal(h.app.store.inbox.listPending("router").length, 0);
    const replies = h.app.store.deliveries
      .listByTarget("console", submitted.trigger.threadId ?? submitted.trigger.id)
      .filter((d) => d.content.includes("provider config broken"));
    assert.equal(replies.length, 1);

    // Error events do not grow once the input is consumed: no error storm.
    const errorsBefore = h.app.events
      .list("system", 100)
      .filter((e) => e.kind === "error").length;
    assert.ok(errorsBefore <= 2, `expected few error events, got ${errorsBefore}`);
    for (let i = 0; i < 4; i++) await h.app.pump();
    const errorsAfter = h.app.events
      .list("system", 100)
      .filter((e) => e.kind === "error").length;
    assert.equal(errorsAfter, errorsBefore);
  } finally {
    await h.close();
  }
});

it("fails a Task visibly when the Worker session cannot open", async () => {
  const h = temporaryApp((factory) => async (opts) => {
    if (opts.session.owner !== "router" && opts.session.owner !== "watchdog")
      throw new Error("worker provider broken");
    return factory(opts);
  });
  try {
    await h.app.start();
    h.app.submitConsole({ text: "build something" });
    for (let i = 0; i < 8; i++) await h.app.pump();

    const tasks = h.app.store.tasks.list();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.status, "failed");
    assert.match(tasks[0]!.result?.notice ?? "", /配置错误|worker provider broken/);

    // Once the task is terminal, further pumps must not add new error events.
    const errorsBefore = h.app.events
      .list("system", 100)
      .filter((e) => e.kind === "error").length;
    for (let i = 0; i < 4; i++) await h.app.pump();
    const errorsAfter = h.app.events
      .list("system", 100)
      .filter((e) => e.kind === "error").length;
    assert.equal(errorsAfter, errorsBefore);
  } finally {
    await h.close();
  }
});
