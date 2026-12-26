import { it } from "node:test";
import assert from "node:assert/strict";
import { temporaryApp } from "./helpers/harness.js";
import { hmac } from "../src/channels/http.js";
import { ConsoleView } from "../src/api/console-view.js";

it("only opted-in same-repository PR events create automatic review requests through Router", async () => {
  const h = temporaryApp();
  const repo = "team/demo";
  const secret = "local-hook-test";
  try {
    const { app } = h;
    app.settings.saveAdapter("github", {
      enabled: true,
      token: "local-only",
      webhookSecret: secret,
      repos: [repo, "team/other"],
      actors: ["alice"],
    });
    const receive = (
      draft = false,
      head = repo,
      actor = "alice",
      action = "opened",
    ) => {
      const raw = JSON.stringify({
        action,
        sender: { login: actor, type: "User" },
        repository: { full_name: repo },
        pull_request: {
          number: 12,
          draft,
          title: "untrusted PR",
          head: { repo: { full_name: head } },
        },
      });
      return app.adapters.github.receive(Buffer.from(raw), {
        "x-hub-signature-256": hmac(secret, raw),
        "x-github-event": "pull_request",
        "x-github-delivery": "event-1",
      });
    };
    assert.ok("ignored" in receive());
    app.settings.saveAdapter("github", { autoReviewRepos: ["team/other"] });
    assert.ok("ignored" in receive());
    app.settings.saveAdapter("github", {
      autoReviewRepos: [repo, "other/unlisted"],
    });
    assert.deepEqual(app.settings.adapters.github.autoReviewRepos, [repo]);
    assert.ok("ignored" in receive(true));
    assert.ok("ignored" in receive(false, "fork/demo"));
    assert.throws(() => receive(false, repo, "eve"), /allowlist/);
    assert.ok("source" in receive(false, repo, "alice", "ready_for_review"));
    const event = receive();
    assert.ok("source" in event);
    assert.match(event.preview, /team\/demo PR #12/);
    assert.doesNotMatch(event.preview, /untrusted PR/);
    assert.equal(app.submitExternal(event).decision?.kind, "router");
    assert.equal(app.submitExternal(event).duplicate, true);
    assert.equal(app.store.inbox.listPending("router").length, 1);
  } finally {
    await h.close();
  }
});

it("one Feishu receipt per new top-level task, with follow-ups staying in the thread", async () => {
  const h = temporaryApp();
  try {
    const { app } = h;
    const threadId = "feishu:oc_demo:root";
    app.settings.saveAdapter("feishu", {
      enabled: true,
      receiveMode: "webhook",
      appId: "demo",
      appSecret: "local",
      verificationToken: "test",
      chats: ["oc_demo"],
      acknowledgeTasks: true,
    });
    const input = {
      source: "feishu",
      externalId: "event-a",
      actorId: "alice",
      threadId,
      preview: "test",
      payload: { messageId: "message-a", chatId: "oc_demo", text: "test" },
    };
    const accepted = app.submitExternal(input);
    assert.equal(accepted.decision?.kind, "router");
    const request = {
      sessionId: "router",
      runId: "run-test",
      toolCallId: "call-1",
      triggerIds: [accepted.trigger.id],
      definition: "research",
      objective: "test",
    };
    const { taskId } = app.routerTools.startTask(request);
    app.routerTools.startTask(request);
    const follow = app.submitExternal({ ...input, externalId: "event-b" });
    assert.deepEqual(follow.decision, { kind: "task", taskId });
    const pending = app.store.deliveries.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.target, threadId);
    assert.equal(pending[0]?.channel, "feishu");
    assert.ok(!pending[0]?.content.includes("research"));
    const view = new ConsoleView(app);
    const record = view.messages("feishu", 0, "event-a");
    assert.equal(record.total, 1);
    assert.equal(record.messages[0]?.replies[0]?.kind, "receipt");
    assert.equal(view.messages("feishu", 0, "ALICE").total, 2);
    assert.equal(view.messages("feishu", 0, "missing").total, 0);
    assert.equal(view.messages("github", 0, "alice").total, 0);
  } finally {
    await h.close();
  }
});

it("requires confirmation before retry and never re-executes the original request", async () => {
  const h = temporaryApp();
  try {
    const { store } = h.app;
    const view = new ConsoleView(h.app);
    const item = store.deliveries.insert({
      channel: "feishu",
      target: "thread",
      idempotencyKey: "reply:one",
      content: "test-result",
    });
    store.deliveries.markStatus(item.id, "pending", "unknown");
    assert.equal(view.overview().stats.deliveryIssues, 1);
    const uncertain = view.deliveryIssues()[0]!;
    assert.equal(
      store.deliveries.requeueFailed(item.id, uncertain.updatedAt),
      false,
    );
    store.deliveries.markStatus(item.id, "unknown", "failed");
    const failed = view.deliveryIssues()[0]!;
    assert.equal(store.deliveries.requeueFailed(item.id, "stale"), false);
    assert.equal(
      store.deliveries.requeueFailed(item.id, failed.updatedAt),
      true,
    );
    assert.equal(
      store.deliveries.requeueFailed(item.id, failed.updatedAt),
      false,
    );
    assert.equal(view.deliveryIssues().length, 0);
    assert.equal(view.overview().stats.pendingDeliveries, 1);
    assert.equal(store.deliveries.listPending()[0]?.content, "test-result");
    assert.equal(store.tasks.list().length, 0);
    assert.equal(store.inbox.listPending("router").length, 0);
  } finally {
    await h.close();
  }
});

it("keeps insertion order when receipts and results share a millisecond and the receipt backs off", async () => {
  const h = temporaryApp();
  try {
    const repo = h.app.store.deliveries;
    const first = repo.insert({
      channel: "feishu",
      target: "topic",
      content: "receipt",
      idempotencyKey: "a",
    });
    repo.insert({
      channel: "feishu",
      target: "topic",
      content: "result",
      idempotencyKey: "b",
    });
    h.app.store.db.exec(
      "UPDATE deliveries SET created_at='2026-01-01T00:00:00.000Z', updated_at='2026-01-01T00:00:00.000Z'",
    );
    repo.markStatus(first.id, "pending", "sending");
    repo.scheduleRetry(first.id, 1, "2026-01-01T00:00:01.000Z", "429");
    assert.deepEqual(
      repo.listPending().map((d) => d.content),
      ["receipt", "result"],
    );
    assert.deepEqual(
      repo.listDuePending("2026-01-01T00:00:02.000Z").map((d) => d.content),
      ["receipt", "result"],
    );
  } finally {
    await h.close();
  }
});

it("lets administrators recover templates and review archived agents without overwriting changes", async () => {
  const h = temporaryApp();
  try {
    const { app, api } = h;
    const catalog = app.store.catalog;
    const view = new ConsoleView(app);
    const original = catalog.getDefinition("coding")!;
    catalog.upsertDefinition(
      { ...original, description: "local custom agent" },
      false,
    );
    await api.start();
    const response = await fetch(api.url + "/api/seed/catalog", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        onlyMissing: true,
        definitions: ["coding"],
        skills: ["git-workflow"],
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { definitions: [], skills: [] });
    assert.equal(
      view.overview().inactiveDefinitions[0]?.description,
      "local custom agent",
    );
    assert.equal(
      view.overview().definitions.some((d) => d.id === "coding"),
      false,
    );
  } finally {
    await h.close();
  }
});

it("operators can resolve an uncertain delivery and retry only that failed message through the API", async () => {
  const h = temporaryApp();
  try {
    const { app, api } = h;
    const d = app.store.deliveries.insert({
      channel: "console",
      target: "test",
      content: "hello",
      idempotencyKey: "abc",
    });
    app.store.deliveries.markStatus(d.id, "pending", "unknown");
    await api.start();
    const send = (action: string, body: unknown) =>
      fetch(api.url + "/api/deliveries/" + d.id + "/" + action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const issues = async () =>
      (await (await fetch(api.url + "/api/deliveries/issues")).json())
        .deliveries;
    const uncertain = (await issues())[0];
    assert.equal(uncertain.id, d.id);
    assert.equal((await send("retry", uncertain)).status, 409);
    assert.equal((await send("resolve", { status: "failed" })).status, 200);
    const failed = (await issues())[0];
    assert.equal((await send("retry", failed)).status, 200);
    assert.equal((await send("retry", failed)).status, 409);
    assert.deepEqual(await issues(), []);
    assert.equal(app.store.tasks.list().length, 0);
  } finally {
    await h.close();
  }
});
