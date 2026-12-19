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

it("exposes operational health through /api/system", async () => {
  const h = temporaryApp();
  try {
    // No app.start(): the health snapshot must be deterministic, and a running
    // pump would consume the seeded stuck input before the assertions run.
    h.app.config.console.admin_token = "fixture-admin";
    await h.api.start();
    const headers = { Authorization: "Bearer fixture-admin" };
    const read = async () =>
      (await (await fetch(`${h.api.url}/api/system`, { headers })).json()) as {
        health: {
          status: string;
          queues: {
            router: { pending: number; oldestSeconds: number };
            workers: { pending: number };
            deliveries: { pending: number };
          };
          errors: {
            lastHour: number;
            recent: { scope: string; summary: string; createdAt: string }[];
          };
          routing: { router: string | null; worker: string | null };
        };
      };

    const healthy = await read();
    assert.equal(healthy.health.status, "ok");
    assert.equal(healthy.health.queues.router.pending, 0);
    assert.equal(healthy.health.errors.lastHour, 0);

    // A journal error degrades the status and shows up in recent errors.
    h.app.events.emit({
      scope: "system",
      kind: "error",
      summary: "Provider probe failed: boom",
    });
    const degraded = await read();
    assert.equal(degraded.health.status, "degraded");
    assert.equal(degraded.health.errors.lastHour, 1);
    assert.equal(degraded.health.errors.recent[0]!.summary, "Provider probe failed: boom");

    // A pending input older than 60s means the runtime is stuck.
    const stuck = h.app.submitConsole({ text: "never processed" });
    h.app.store.db
      .prepare("UPDATE inbox SET created_at = ? WHERE trigger_id = ?")
      .run(new Date(Date.now() - 120_000).toISOString(), stuck.trigger.id);
    const attention = await read();
    assert.equal(attention.health.status, "attention");
    assert.equal(attention.health.queues.router.pending, 1);
    assert.ok(attention.health.queues.router.oldestSeconds >= 120);
  } finally {
    await h.close();
  }
});

it("settles an interrupted Router run instead of spinning when the session cannot open", async () => {
  const h = temporaryApp(() => async () => {
    throw new Error("provider config broken");
  });
  try {
    await h.app.start();
    // Simulate a crashed turn: a pending run with the input already accepted,
    // no pending inbox entries — the state crash recovery produces.
    const submitted = h.app.submitConsole({ text: "interrupted work" });
    const session = h.app.sessions.ensureSession("router");
    const run = h.app.store.runs.create(session.id);
    h.app.store.inbox.bindToRun(
      [h.app.store.inbox.listPending("router")[0]!.id],
      run.id,
    );

    for (let i = 0; i < 5; i++) await h.app.pump();

    assert.equal(h.app.store.runs.get(run.id)!.status, "failed");
    assert.equal(h.app.store.inbox.listPending("router").length, 0);
    const replies = h.app.store.deliveries
      .listByTarget("console", submitted.trigger.threadId ?? submitted.trigger.id)
      .filter((d) => d.content.includes("provider config broken"));
    assert.equal(replies.length, 1);

    // Once settled, further pumps must not keep erroring on the dead run.
    const errorsBefore = h.app.events
      .list("system", 100)
      .filter((e) => e.kind === "error").length;
    for (let i = 0; i < 3; i++) await h.app.pump();
    const errorsAfter = h.app.events
      .list("system", 100)
      .filter((e) => e.kind === "error").length;
    assert.equal(errorsAfter, errorsBefore);
  } finally {
    await h.close();
  }
});
