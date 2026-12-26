import assert from "node:assert/strict";
import { it } from "node:test";
import { httpServer, temporaryApp } from "./helpers/harness.js";

const fixture = {
  id: "office",
  name: "Private gateway",
  protocol: "openai-compatible",
  baseUrl: "http://127.0.0.1:9/v1",
  apiKey: "fixture-key",
  models: ["fast", "strong"],
};
it("saves a provider and first routes atomically, without replacing existing defaults", async (t) => {
  const h = temporaryApp();
  t.after(() => h.close());
  const s = h.app.settings;
  const initialModels = { router: "fast", agent: "strong" };
  assert.throws(
    () =>
      s.saveProvider({
        ...fixture,
        initialModels: { ...initialModels, router: "unknown" },
      }),
    /attached/,
  );
  assert.equal(s.snapshot().providers.length, 0);
  const result = s.saveProvider({
    ...fixture,
    initialModels,
    models: ["fast", "strong", "fast"],
    modelConfigs: { strong: { contextWindow: 32000 } },
  });
  assert.equal(result.routing.router?.model, "fast");
  assert.equal(result.routing.agent?.model, "strong");
  assert.deepEqual(result.providers[0]!.models, ["fast", "strong"]);
  assert.ok(!JSON.stringify(result).includes(fixture.apiKey));
  assert.throws(
    () => s.saveProvider({ ...fixture, createOnly: true }),
    /exists/,
  );
  s.saveProvider({ ...fixture, id: "other", initialModels });
  s.saveProvider({ ...fixture, apiKey: "", name: "Updated" });
  assert.equal(s.provider("office").apiKey, fixture.apiKey);
  assert.equal(s.resolve("agent").contextWindow, 32000);
  assert.equal(s.snapshot().providers[0]?.id, "office");
  assert.throws(
    () => s.saveProvider({ ...fixture, models: ["fast"] }),
    /still in use/,
  );
  assert.throws(
    () =>
      s.saveRouting({
        ...s.routing,
        profiles: { special: { providerId: "office", model: "ghost" } },
      }),
    /not configured/,
  );
  assert.deepEqual(s.routing, result.routing);
});

it("keeps pinned models available to active agents and unfinished tasks", async (t) => {
  const h = temporaryApp();
  t.after(() => h.close());
  await h.api.start();
  const { store, settings } = h.app;
  settings.saveProvider(fixture);
  const definition = {
    ...store.catalog.getDefinition("coding")!,
    modelSelection: { providerId: fixture.id, model: "strong" },
  };
  store.catalog.upsertDefinition(definition);
  const remove = () =>
    fetch(h.api.url + "/api/settings/providers", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...fixture, models: ["fast"] }),
    });
  assert.equal((await remove()).status, 409);
  const task = store.tasks.insert({
    ownerId: "test",
    objective: "pin",
    originTriggerId: "test",
    definition,
    workspacePath: h.dir,
  });
  store.catalog.setActive(definition.id, false);
  assert.equal((await remove()).status, 409);
  const deletion = await fetch(h.api.url + "/api/settings/providers/office", {
    method: "DELETE",
  });
  assert.equal(deletion.status, 409);
  store.tasks.transition(task.id, "pending", "cancelled");
  assert.equal((await remove()).status, 200);
});

it("only reuses a stored credential on the original origin and supports explicitly clearing it", async (t) => {
  const h = temporaryApp();
  t.after(() => h.close());
  await h.api.start();
  const s = h.app.settings;
  s.saveProvider(fixture);
  const changed = { ...fixture, baseUrl: "http://127.0.0.1:10/v1", apiKey: "" };
  const response = await fetch(h.api.url + "/api/settings/probe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...changed,
      providerId: fixture.id,
      action: "models",
    }),
  });
  assert.equal(response.status, 400);
  assert.throws(() => s.saveProvider(changed), /Re-enter/);
  assert.equal(s.provider(fixture.id).apiKey, fixture.apiKey);
  s.saveProvider({ ...changed, clearApiKey: true });
  assert.equal(s.provider(fixture.id).apiKey, "");
});

it("probes Anthropic from a root or versioned base and normalizes model listings", async (t) => {
  const paths: string[] = [];
  const remote = await httpServer((req, res) => {
    paths.push(req.url!);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        req.url?.endsWith("/models")
          ? {
              data: [
                { id: " one " },
                { id: "one" },
                null,
                { id: "" },
                { id: 42 },
              ],
            }
          : { content: [{ type: "text", text: "ok" }] },
      ),
    );
  });
  t.after(() => remote.close());
  const h = temporaryApp();
  t.after(() => h.close());
  await h.api.start();
  for (const baseUrl of [remote.url, remote.url + "/v1/"]) {
    for (const action of ["models", "test"]) {
      const response = await fetch(h.api.url + "/api/settings/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl,
          protocol: "anthropic",
          apiKey: "key",
          action,
          model: "one",
        }),
      });
      assert.equal(response.status, 200);
      if (action === "models")
        assert.deepEqual(await response.json(), { models: ["one"] });
    }
  }
  assert.deepEqual(paths, [
    "/v1/models",
    "/v1/messages",
    "/v1/models",
    "/v1/messages",
  ]);
  assert.equal(h.app.settings.snapshot().providers.length, 0);
});
