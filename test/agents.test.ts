import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agents/store.js";
import { temporaryApp } from "./helpers/harness.js";
import { pizzaHarness } from "./helpers/pizza.js";

const blank = {
  instructions: "",
  description: "",
  providerId: null,
  model: null,
  tools: [] as string[],
  allowShell: null,
  skills: [] as string[],
};

describe("agent versions", () => {
  it("keeps versions immutable and leaves the pin on the version that was selected", () => {
    const dir = mkdtempSync(join(tmpdir(), "osa-agents-"));
    try {
      const lookupProvider = (id: string) =>
        id === "local" ? { models: ["small", "large"] } : null;
      const store = new AgentStore(dir, {
        routerInstructions: "ORG_RULE",
        lookupProvider,
      });
      assert.equal(statSync(store.file).mode & 0o777, 0o600);
      assert.deepEqual(store.bindings.router, { agentId: "router", version: 1 });
      assert.equal(store.version("router", 1).parameters.instructions, "ORG_RULE");

      store.addVersion("router", {
        parameters: { ...blank, instructions: "PINNED_V2", providerId: "local", model: "small" },
      });
      store.addVersion("router", {
        parameters: { ...blank, instructions: "NEWER_V3", providerId: "local", model: "large" },
      });
      assert.equal(store.version("router", 1).parameters.instructions, "ORG_RULE");
      assert.equal(store.version("router", 2).parameters.instructions, "PINNED_V2");
      assert.deepEqual(store.bindings.router, { agentId: "router", version: 1 });
      const onDisk = JSON.parse(readFileSync(store.file, "utf8"));
      assert.equal(onDisk.agents.find((agent: { id: string }) => agent.id === "router").versions[0].parameters.instructions, "ORG_RULE");

      store.saveBindings({ router: { agentId: "router", version: 2 } });
      assert.equal(store.pinned("router")?.parameters.instructions, "PINNED_V2");
      assert.equal(store.pinned("router")?.parameters.model, "small");
      assert.equal(store.version("router", 3).parameters.instructions, "NEWER_V3");

      const reloaded = new AgentStore(dir, {
        routerInstructions: "CHANGED_ON_RESTART",
        lookupProvider,
      });
      assert.equal(reloaded.version("router", 1).parameters.instructions, "ORG_RULE");
      assert.equal(reloaded.pinned("router")?.version, 2);
      const editable = reloaded.version("router", 2);
      editable.parameters.instructions = "mutated";
      assert.equal(reloaded.version("router", 2).parameters.instructions, "PINNED_V2");
      assert.throws(() => reloaded.addVersion("router", {
        parameters: { ...blank, providerId: "missing", model: "small" },
      }), /Unknown provider/);
      assert.throws(() => reloaded.addVersion("watchdog", {
        parameters: { ...blank, tools: ["start_task"] },
      }), /cannot use start_task/);
      assert.throws(() => reloaded.saveBindings({
        workers: { coding: { agentId: "router", version: 1 } },
      }), /not a worker/);
      assert.throws(() => reloaded.remove("router"), /pinned/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("snapshots a pinned worker version onto new tasks and keeps the previous task on its version", async () => {
    const prompts: string[] = [];
    const h = temporaryApp((factory) => async (opts) => {
      prompts.push(`${opts.session.owner}:${opts.systemPrompt ?? ""}`);
      return factory(opts);
    });
    const request = (path: string, body?: unknown, method = "PUT") =>
      fetch(h.api.url + path, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    try {
      await h.api.start();
      await h.app.start();
      h.app.settings.saveProvider({
        id: "local",
        name: "Local",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "agent-secret-key",
        models: ["small", "large"],
      });
      const created = await request("/api/agents", {
        id: "helper",
        name: "Helper",
        role: "worker",
        parameters: {
          ...blank,
          instructions: "PINNED_WORKER_V1",
          providerId: "local",
          model: "small",
        },
      }, "POST");
      assert.equal(created.status, 200);
      const createdBody = await created.text();
      assert.equal(createdBody.includes("agent-secret-key"), false);
      await request("/api/agents/helper/versions", {
        parameters: { ...blank, instructions: "NEWER_WORKER_V2", providerId: "local", model: "large" },
      }, "POST");
      assert.equal((await request("/api/agents/bindings", {
        workers: { coding: { agentId: "helper", version: 1 } },
      })).status, 200);
      const blocked = await request("/api/settings/providers/local", undefined, "DELETE");
      assert.equal(blocked.status, 409);
      assert.match(await blocked.text(), /agent version/);

      const coding = h.app.store.catalog.getDefinition("coding")!;
      const firstTrigger = h.app.submitConsole({ text: "first goal" }).trigger;
      const first = h.app.routerTools.startTask({
        sessionId: "router",
        runId: "fixture",
        toolCallId: `start-${firstTrigger.id}`,
        triggerIds: [firstTrigger.id],
        definition: "coding",
        objective: "first goal",
      });
      const task = h.app.store.tasks.get(first.taskId)!;
      assert.deepEqual(task.definition.agentRef, { agentId: "helper", version: 1 });
      assert.match(task.definition.systemPrompt, /PINNED_WORKER_V1/);
      assert.equal(task.definition.systemPrompt.includes("NEWER_WORKER_V2"), false);
      assert.deepEqual(task.definition.modelSelection, { providerId: "local", model: "small" });
      assert.equal(task.definition.cli?.allowShell, coding.cli?.allowShell);
      assert.deepEqual(task.definition.tools, coding.tools);
      assert.deepEqual(task.definition.skills, coding.skills);

      h.app.agents.addVersion("router", {
        parameters: { ...blank, instructions: "PINNED_ROUTER_V2" },
      });
      h.app.agents.addVersion("router", {
        parameters: { ...blank, instructions: "NEWER_ROUTER_V3" },
      });
      h.app.agents.saveBindings({ router: { agentId: "router", version: 2 } });
      const pinned = h.app.agentRuntime.resolveRun({ owner: "router" });
      assert.match(pinned.systemPrompt, /PINNED_ROUTER_V2/);
      assert.equal(pinned.systemPrompt.includes("NEWER_ROUTER_V3"), false);
      h.app.submitConsole({ text: "route the pinned router" });
      for (let i = 0; i < 8 && !prompts.some((line) => line.includes("PINNED_ROUTER_V2")); i++)
        await h.app.pump();
      assert.ok(prompts.some((line) => line.startsWith("router:") && line.includes("PINNED_ROUTER_V2")));
      assert.equal(prompts.some((line) => line.includes("NEWER_ROUTER_V3")), false);

      h.app.agents.saveBindings({
        router: { agentId: "router", version: 3 },
        workers: { coding: { agentId: "helper", version: 2 } },
      });
      assert.equal(h.app.store.tasks.get(first.taskId)!.definition.agentRef?.version, 1);
      const secondTrigger = h.app.submitConsole({ text: "second goal" }).trigger;
      const second = h.app.routerTools.startTask({
        sessionId: "router",
        runId: "fixture-2",
        toolCallId: `start-${secondTrigger.id}`,
        triggerIds: [secondTrigger.id],
        definition: "coding",
        objective: "second goal",
      });
      const nextTask = h.app.store.tasks.get(second.taskId)!;
      assert.equal(nextTask.definition.agentRef?.version, 2);
      assert.match(nextTask.definition.systemPrompt, /NEWER_WORKER_V2/);
      assert.equal(h.app.agentRuntime.resolveRun({ owner: first.taskId }).selection?.model, "small");
      assert.equal(h.app.agentRuntime.resolveRun({ owner: second.taskId }).selection?.model, "large");
      h.app.submitConsole({ text: "route the newer router" });
      for (let i = 0; i < 8 && !prompts.some((line) => line.includes("NEWER_ROUTER_V3")); i++)
        await h.app.pump();
      assert.ok(prompts.some((line) => line.startsWith("router:") && line.includes("NEWER_ROUTER_V3")));
    } finally {
      await h.close();
    }
  });
});

it("runs the pinned agent version through Pizza and ignores a newer unpinned version", async () => {
  const h = await pizzaHarness(() => ({ text: "Version bound" }));
  try {
    const provider = h.app.settings.provider("probe");
    h.app.settings.saveProvider({
      ...provider,
      models: ["router", "router-v1", "router-v2", "worker-a", "worker-b", "worker-v2"],
    });
    h.app.agents.addVersion("router", {
      parameters: {
        ...blank,
        instructions: "PINNED_ROUTER_V2",
        providerId: "probe",
        model: "router-v1",
      },
    });
    h.app.agents.addVersion("router", {
      parameters: {
        ...blank,
        instructions: "NEWER_ROUTER_V3",
        providerId: "probe",
        model: "router-v2",
      },
    });
    h.app.agents.create({
      id: "helper",
      name: "Helper",
      role: "worker",
      parameters: {
        ...blank,
        instructions: "PINNED_WORKER_V1",
        description: "Pinned helper",
        providerId: "probe",
        model: "worker-b",
      },
    });
    h.app.agents.addVersion("helper", {
      parameters: {
        ...blank,
        instructions: "NEWER_WORKER_V2",
        providerId: "probe",
        model: "worker-v2",
      },
    });
    h.app.agents.addVersion("watchdog", {
      parameters: { ...blank, instructions: "PINNED_WATCHDOG", tools: ["list_tasks"] },
    });
    h.app.agents.addVersion("watchdog", {
      parameters: { ...blank, instructions: "NEWER_WATCHDOG", tools: ["read_task"] },
    });
    h.app.agents.saveBindings({
      router: { agentId: "router", version: 2 },
      watchdog: { agentId: "watchdog", version: 2 },
      workers: { coding: { agentId: "helper", version: 1 } },
    });

    h.app.submitConsole({ text: "route with the pinned router" });
    assert.equal(await h.app.routerLoop.tick(), true);
    const routerBody = JSON.stringify(h.requests[0]);
    assert.equal(h.requests[0].model, "router-v1");
    assert.match(routerBody, /PINNED_ROUTER_V2/);
    assert.equal(routerBody.includes("NEWER_ROUTER_V3"), false);

    const id = h.task("coding", "run pinned worker");
    await h.app.workerLoop.tick(id);
    const workerRequest = h.requests.find((request) => request.model === "worker-b");
    assert.ok(workerRequest, "worker run should use the pinned model");
    const workerBody = JSON.stringify(workerRequest);
    assert.match(workerBody, /PINNED_WORKER_V1/);
    assert.equal(workerBody.includes("NEWER_WORKER_V2"), false);
    assert.equal(h.requests.some((request) => request.model === "worker-v2"), false);
    assert.deepEqual(h.app.store.tasks.get(id)!.definition.agentRef, {
      agentId: "helper",
      version: 1,
    });

    h.app.config.supervisor.stall_after_sec = 60;
    const stalled = h.app.store.tasks.insert({
      ownerId: "owner",
      objective: "stalled task",
      definition: h.app.store.catalog.getDefinition("coding")!,
      originTriggerId: "fixture",
      workspacePath: join(h.dir, "stalled"),
      status: "waiting",
    });
    h.app.store.db
      .prepare("UPDATE tasks SET updated_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 120_000).toISOString(), stalled.id);
    assert.equal(await h.app.watchdogLoop.tick(), true);
    const watchdogRequest = h.requests.find((request) =>
      JSON.stringify(request).includes("PINNED_WATCHDOG"),
    );
    assert.ok(watchdogRequest);
    const watchdogBody = JSON.stringify(watchdogRequest);
    assert.equal(watchdogBody.includes("NEWER_WATCHDOG"), false);
    const names = (watchdogRequest.tools as { function: { name: string } }[]).map(
      (tool) => tool.function.name,
    );
    assert.deepEqual(names, ["list_tasks"]);
  } finally {
    await h.close();
  }
});
