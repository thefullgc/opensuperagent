import { it } from "node:test";
import assert from "node:assert/strict";
import { temporaryApp, httpServer, jsonBody, delay } from "./helpers/harness.js";
import { Scheduler } from "../src/schedule/index.js";
import { nextRunAt, parseCron } from "../src/schedule/cron.js";

it("runs a pinned role without router re-selection and retains console history", async () => {
  const h = temporaryApp();
  const { app } = h;
  try {
    const store = app.store;
    const notifications: string[] = [];
    app.delivery.register({ name: "telegram", async send(d) {
      notifications.push(d.target);
      return { externalMessageId: "fixture-receipt" };
    }});
    store.threads.ensure({ id: "fixture-room", source: "telegram" });
    store.schedules.upsert({
      id: "daily", objective: "verify login", cron: "* * * * *",
      definition: "qa", notifyThread: "fixture-room",
    });
    app.scheduler.reload();
    assert.ok(app.scheduler.triggerNow("daily"));
    assert.equal(store.inbox.listPending("router").length, 0);
    assert.equal(app.scheduler.tick(new Date(Date.now() + 120000)), 0);
    assert.equal(store.tasks.list().length, 1);
    const task = store.tasks.list()[0]!;
    assert.equal(task.definition.id, "qa");
    for (let i = 0; i < 20; i++) {
      await app.pump();
      if (store.schedules.history("daily")[0]?.delivery === "sent") break;
      await delay(20);
    }
    const [run] = store.schedules.history("daily");
    assert.equal(run?.status, "completed");
    assert.equal(run?.worker, "qa");
    assert.equal(run?.delivery, "sent");
    assert.equal(run?.notification, "sent");
    assert.deepEqual(notifications, ["fixture-room"]);
    assert.equal(store.schedules.hasOpenRun("daily"), false);
    store.schedules.upsert({ id: "bad", objective: "missing worker", cron: "* * * * *", definition: "missing" });
    app.scheduler.triggerNow("bad");
    assert.equal(store.schedules.history("bad")[0]?.status, "failed");
    assert.equal(store.inbox.listPending("router").length, 0);
  } finally { await h.close(); }
});

it("removes stale YAML schedules without deleting managed schedules", async () => {
  const h = temporaryApp();
  try {
    const deps = { store: h.app.store, submit() {} };
    const spec = { id: "old", objective: "old", cron: "* * * * *" };
    new Scheduler([spec], deps);
    deps.store.schedules.upsert({ ...spec, id: "managed", enabled: false });
    const scheduler = new Scheduler([], deps);
    assert.deepEqual(deps.store.schedules.list().map((s) => s.id), ["managed"]);
    assert.equal(scheduler.tick(new Date(Date.now() + 120000)), 0);
    assert.equal(nextRunAt(parseCron("0 9 * * 1-5"), new Date("2026-12-25T09:00Z"))?.toISOString(),
      "2026-12-28T09:00:00.000Z");
  } finally { await h.close(); }
});

it("accepts split SSE replies without EOF and reconnects expired sessions without replaying writes", async () => {
  const h = temporaryApp();
  let sessions = 0;
  let calls = 0;
  const server = await httpServer(async (req, res) => {
    if (req.method === "DELETE") { res.end(); return; }
    const { id, method } = await jsonBody(req);
    if (method === "initialize") {
      res.setHeader("Mcp-Session-Id", "session-" + ++sessions);
      res.end(JSON.stringify({ id, result: {} }));
    } else if (method === "notifications/initialized") {
      res.writeHead(202); res.end();
    } else if (method === "tools/list") {
      res.end(JSON.stringify({ id, result: { tools: [{ name: "echo" }] } }));
    } else if (++calls === 1) {
      res.writeHead(404); res.end("expired");
    } else {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"id":999,"result":{}}\r\n\r\ndata: {');
      await delay(10);
      res.write('"id":' + id + ',"result":{"content":[{"type":"text","text":"ok"}]}}\n\n');
    }
  });
  try {
    h.app.settings.saveMcpServer({ id: "demo", name: "demo", transport: "http", url: server.url, timeoutMs: 2000 });
    const call = () => h.app.mcp.callTool({ serverId: "demo", toolName: "echo", allowedServerIds: ["demo"], args: {} });
    await assert.rejects(call(), /404/);
    assert.equal(calls, 1);
    assert.equal(h.app.mcp.status()[0]?.state, "failed");
    assert.deepEqual((await call()).content, [{ type: "text", text: "ok" }]);
    assert.equal(sessions, 2);
    assert.equal(calls, 2);
    assert.equal(h.app.mcp.status()[0]?.lastError, null);
  } finally { await h.close(); await server.close(); }
});

it("routes a clarification to the lead and resumes the child once", async () => {
  const { subtaskCommand } = await import("../src/worker/subtask-command.js");
  const h = temporaryApp();
  const { store, routerTools, workerControls } = h.app;
  try {
    const trigger = h.app.submitConsole({ text: "investigate" }).trigger;
    const params = { sessionId: "s", runId: "r", triggerIds: [trigger.id], definition: "coding", objective: "investigate" };
    const parent = routerTools.startTask({ ...params, toolCallId: "lead" }).taskId;
    const child = routerTools.startTask({ ...params, parentTaskId: parent, toolCallId: "child" }).taskId;
    for (const id of [parent, child]) store.inbox.markDone(store.inbox.listPending(id).map((i) => i.id));
    store.tasks.transition(parent, "pending", "waiting");
    workerControls.submitResult({ ...params, taskId: child, toolCallId: "ask", outcome: "needs_input",
      notice: "Which branch?", summary: "Select a branch" });
    assert.equal(store.tasks.get(parent)?.status, "pending");
    assert.equal(store.inbox.listPending(parent).length, 1);
    const command = subtaskCommand({ store, routerTools, taskId: parent, sessionId: "s", runId: () => "r" });
    const reply = command.parseArguments!(["reply", "--id", child, "--text", "main"]);
    await command.execute("answer", reply);
    await command.execute("answer", reply);
    assert.equal(store.tasks.get(child)?.status, "pending");
    assert.equal(store.inbox.listPending(child).length, 1);
  } finally { await h.close(); }
});
