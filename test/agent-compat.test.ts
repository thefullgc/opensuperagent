import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { loadConfig } from "../src/config.js";
import { loadLlmConfig } from "../src/llm/client.js";
import { SettingsStore } from "../src/settings/store.js";
import { Store } from "../src/storage/index.js";
import { temporaryApp } from "./helpers/harness.js";

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "osa-agent-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("merges older limits with the engine, preferring explicit agent values", (t) => {
  const file = join(scratch(t), "config.yaml");
  writeFileSync(
    file,
    [
      "worker: { max_llm_calls: 8, tool_result_max_chars: 700 }",
      "agent: { engine: auto, max_llm_calls: 0 }",
    ].join("\n"),
  );
  const config = loadConfig(file);
  assert.deepEqual(config.agent, {
    engine: "pizza",
    max_llm_calls: 0,
    tool_result_max_chars: 700,
  });
  assert.ok(!("worker" in config));
  writeFileSync(file, "worker: { max_llm_calls: -1 }");
  assert.throws(() => loadConfig(file), /max_llm_calls/);
});

it("upgrades saved routes and setup steps without renaming provider model IDs", (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "secrets"));
  const secrets = join(dir, "secrets", "llm.json");
  writeFileSync(
    secrets,
    JSON.stringify({ apiKey: "test", workerModel: "worker-fast" }),
  );
  assert.equal(loadLlmConfig(dir)?.agentModel, "worker-fast");
  const original = new SettingsStore(dir, loadLlmConfig(dir));
  const settings = JSON.parse(readFileSync(original.file, "utf8"));
  const route = settings.routing.agent;
  settings.routing = {
    router: settings.routing.router,
    worker: route,
    profiles: {
      "worker-fast": route,
      "worker-strong": route,
      "agent-strong": { ...route, model: "new-model" },
      "worker-custom": route,
    },
  };
  settings.setup.skipped = ["workers", "skills"];
  writeFileSync(original.file, JSON.stringify(settings));
  const restored = new SettingsStore(dir);
  assert.ok(restored.ready);
  assert.deepEqual(restored.routing.agent, route);
  assert.equal(
    restored.resolve("agent", "agent-fast").agentModel,
    "worker-fast",
  );
  assert.equal(
    restored.resolve("agent", "worker-strong").agentModel,
    "new-model",
  );
  assert.deepEqual(restored.routing.profiles["worker-custom"], route);
  assert.deepEqual(restored.skipSetup("workers").skipped, ["agents", "skills"]);
  const saved = JSON.parse(readFileSync(original.file, "utf8"));
  assert.ok(!("worker" in saved.routing));
  assert.ok(!("worker-fast" in saved.routing.profiles));
  assert.deepEqual(saved.routing.profiles["agent-fast"], route);
});

it("opens a v12 catalog and resolves legacy profiles without rewriting task history", (t) => {
  const dir = scratch(t);
  const path = join(dir, "state.sqlite");
  const before = Store.open(path);
  const spec = {
    id: "research",
    description: "Custom",
    systemPrompt: "你是调研型 Worker。这里是团队自定义的提示词。",
    model: "worker-strong",
    skills: [],
    tools: ["_read"],
    modelSelection: { providerId: "example", model: "worker-fast" },
  };
  const task = before.tasks.insert({
    ownerId: "owner",
    objective: "Check docs",
    definition: spec,
    originTriggerId: "test",
    workspacePath: dir,
  });
  const snapshot = JSON.stringify(spec);
  before.db.exec(`
    ALTER TABLE agent_definitions RENAME TO worker_definitions;
    DELETE FROM schema_migrations WHERE version = 13;
  `);
  before.db
    .prepare("INSERT INTO worker_definitions VALUES (?, ?, 0, ?)")
    .run(spec.id, snapshot, new Date().toISOString());
  const triage = JSON.parse(readFileSync("seed/definitions/triage.json", "utf8"));
  const original = {
    ...triage,
    systemPrompt: triage.systemPrompt.replace("智能体", " Worker"),
    model: "worker-fast",
  };
  before.db
    .prepare("INSERT INTO worker_definitions VALUES (?, ?, 1, ?)")
    .run(triage.id, JSON.stringify(original), new Date().toISOString());
  before.db
    .prepare("UPDATE tasks SET definition = ? WHERE id = ?")
    .run(snapshot, task.id);
  before.close();

  const after = Store.open(path);
  t.after(() => after.close());
  const normalized = { ...spec, model: "agent-strong" };
  assert.deepEqual(after.catalog.listDefinitions(), [
    { spec: normalized, active: false },
    { spec: triage, active: true },
  ]);
  assert.deepEqual(after.tasks.get(task.id)?.definition, normalized);
  assert.equal(
    after.db.prepare("SELECT definition FROM tasks WHERE id=?").get(task.id)
      ?.definition,
    snapshot,
  );
  after.catalog.setActive(spec.id, true);
  assert.deepEqual(after.catalog.listActiveDefinitions(), [normalized, triage]);
});

it("accepts legacy capability assignments and respects an explicit empty agent list", async (t) => {
  const h = temporaryApp();
  t.after(() => h.close());
  await h.api.start();
  const put = (path: string, body: object) =>
    fetch(h.api.url + "/api/" + path, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const skill = { description: "Notes", workerIds: ["docs"] };
  const docs = () => h.app.store.catalog.getDefinition("docs")!;
  assert.equal((await put("skills/notes", skill)).status, 200);
  assert.ok(docs().skills.includes("notes"));
  assert.equal(
    (await put("skills/notes", { ...skill, agentIds: [] })).status,
    200,
  );
  assert.ok(!docs().skills.includes("notes"));
  assert.equal(
    (
      await put("mcp/servers/notes", {
        name: "Notes",
        transport: "http",
        url: "https://example.com/mcp",
        workerIds: ["docs"],
      })
    ).status,
    200,
  );
  assert.ok(docs().mcpServers?.includes("notes"));
});
